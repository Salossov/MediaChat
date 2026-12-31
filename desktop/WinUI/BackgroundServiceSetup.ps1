$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
$PSModuleAutoLoadingPreference = 'None'
foreach ($module in 'Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Utility', 'CimCmdlets') {
    Import-Module ([IO.Path]::Combine($env:PSModulePath, $module, $module + '.psd1'))
}
$name = 'MediaChatBackground'
$account = 'NT AUTHORITY\LocalService'
$root = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'MediaChat Background'
$exe = Join-Path $root 'MediaChat.exe'
$command = '"' + $exe + '" --windows-service'

function Open-ProtectedDirectory([string]$path, [string]$sddl) {
    $sections = [Security.AccessControl.AccessControlSections]'Owner, Access'
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetSecurityDescriptorSddlForm($sddl, $sections)
    if (![IO.Directory]::Exists($path)) { [IO.Directory]::CreateDirectory($path, $security) | Out-Null }
    $directory = Get-Item -LiteralPath $path -Force
    if (($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $directory.GetAccessControl($sections).GetSecurityDescriptorSddlForm($sections) -cne
        $security.GetSecurityDescriptorSddlForm($sections)) { throw 'Unexpected permissions on the MediaChat service directory.' }
}

try {
    $programFiles = Get-Item -LiteralPath ([IO.Path]::GetDirectoryName($root))
    if ($programFiles.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Program Files is a reparse point.' }
    Open-ProtectedDirectory $root 'O:BAD:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;LS)(A;OICI;0x1200a9;;;BU)'
    $lock = [IO.File]::Open((Join-Path $root 'setup.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    try {
        $config = Get-CimInstance -ClassName Win32_Service -Filter "Name='$name'"
        if ($config -and ($config.PathName -ine $command -or $config.StartName -ine $account)) {
            throw 'An unrelated service has the same name.'
        }

        if (!$enable) {
            if ($config) {
                $service = Get-Service -Name $name
                if ($service.Status -ne 'Stopped') {
                    Stop-Service -InputObject $service
                    $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(15))
                }
                Set-Service -Name $name -StartupType Disabled
            }
            exit 0
        }

        Open-ProtectedDirectory (Join-Path $root 'Updates') 'O:BAD:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1301bf;;;LS)(A;OICI;0x1200a9;;;BU)'
        $source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($sourcePath64))
        if ((Test-Path -LiteralPath $exe) -and ((Get-Item -LiteralPath $exe -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'The service executable is a reparse point.'
        }
        if (!$config -or !(Test-Path -LiteralPath $exe)) {
            if ($expectedSha256 -cnotmatch '^[0-9a-f]{64}$') { throw 'The installation file hash is missing.' }
            $temp = Join-Path $root ('install-' + [Guid]::NewGuid().ToString('N') + '.tmp')
            try {
                [IO.File]::Copy($source, $temp, $false)
                if ((Get-FileHash -LiteralPath $temp -Algorithm SHA256).Hash -ine $expectedSha256) {
                    throw 'The installation file changed during elevation.'
                }
                if ([IO.File]::Exists($exe)) { [IO.File]::Replace($temp, $exe, $null) }
                else { [IO.File]::Move($temp, $exe) }
            } finally { [IO.File]::Delete($temp) }
        }

        if (!$config) {
            $result = Invoke-CimMethod -ClassName Win32_Service -MethodName Create -Arguments @{
                Name = $name; DisplayName = 'MediaChat Background Service'; PathName = $command
                ServiceType = [byte]16; ErrorControl = [byte]1; StartMode = 'Manual'; DesktopInteract = $false
                StartName = $account; StartPassword = ''
            }
            if ($result.ReturnValue -ne 0) { throw "Windows could not create the MediaChat service ($($result.ReturnValue))." }
            Set-Service -Name $name -Description 'Prepares signed MediaChat updates before Windows sign-in.'
        }

        Set-Service -Name $name -StartupType Automatic
        try {
            Start-Service -Name $name
            (Get-Service -Name $name).WaitForStatus('Running', [TimeSpan]::FromSeconds(15))
        } catch {
            if (!$config -or $config.StartMode -ne 'Auto') { Set-Service -Name $name -StartupType Disabled }
            throw
        }
    } finally { $lock.Dispose() }
} catch {
    Write-Error -ErrorAction Continue $_
    exit 1
}
