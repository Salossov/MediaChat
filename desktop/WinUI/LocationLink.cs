using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Windows.Storage;
using SystemLauncher = Windows.System.Launcher;

namespace MediaChat;

public sealed class LocationLink : HyperlinkButton
{
    public static readonly DependencyProperty LocationProperty = DependencyProperty.Register(
        nameof(Location), typeof(string), typeof(LocationLink), new PropertyMetadata(null, OnLocationChanged));
    public static readonly DependencyProperty CaptionProperty = DependencyProperty.Register(
        nameof(Caption), typeof(string), typeof(LocationLink), new PropertyMetadata(null, OnLocationChanged));

    private readonly TextBlock label = new() { TextTrimming = TextTrimming.CharacterEllipsis, MaxLines = 1 };

    public LocationLink()
    {
        Content = label;
        MinWidth = 0;
        Padding = new Thickness(0);
        HorizontalAlignment = HorizontalAlignment.Stretch;
        HorizontalContentAlignment = HorizontalAlignment.Left;
        IsEnabled = false;
        Click += OpenLocation;
    }

    public string Location
    {
        get => (string)GetValue(LocationProperty);
        set => SetValue(LocationProperty, value);
    }

    public string Caption
    {
        get => (string)GetValue(CaptionProperty);
        set => SetValue(CaptionProperty, value);
    }

    private static void OnLocationChanged(DependencyObject sender, DependencyPropertyChangedEventArgs args)
    {
        var link = (LocationLink)sender;
        var value = link.Location ?? "";
        var web = WebAddress(value) != null;
        link.label.Text = link.Caption ?? value;
        link.IsEnabled = web || IsLocalPath(value);
        ToolTipService.SetToolTip(link, value.Length == 0 ? null : value);
        AutomationProperties.SetName(link, value);
        AutomationProperties.SetHelpText(link, web ? "Открыть в браузере" : "Открыть в проводнике");
    }

    private static Uri WebAddress(string value) => Uri.TryCreate(value, UriKind.Absolute, out var uri) &&
        (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp) && uri.Host.Length > 0 &&
        uri.UserInfo.Length == 0 ? uri : null;

    private static bool IsLocalPath(string value) => !string.IsNullOrEmpty(value) && value.Length > 2 &&
        char.IsAsciiLetter(value[0]) && value[1] == ':' && Path.IsPathFullyQualified(value);

    private async void OpenLocation(object sender, RoutedEventArgs args)
    {
        var location = Location;
        try
        {
            if (WebAddress(location) is { } uri)
            {
                if (!await SystemLauncher.LaunchUriAsync(uri)) throw new IOException("Адрес недоступен.");
                return;
            }
            if (!IsLocalPath(location)) return;
            var path = Paths.Local(location, false);
            if (File.Exists(path))
            {
                OpenExplorerFile(path);
                return;
            }
            while (path != null && !Directory.Exists(path)) path = Path.GetDirectoryName(path);
            if (path == null) throw new IOException("Папка недоступна.");
            var folder = await StorageFolder.GetFolderFromPathAsync(path);
            if (!await SystemLauncher.LaunchFolderAsync(folder)) throw new IOException("Папка недоступна.");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or COMException)
        {
            var message = new ToolTip { Content = "Не удалось открыть: " + location, IsOpen = true };
            ToolTipService.SetToolTip(this, message);
        }
    }

    internal static void OpenExplorerFile(string path)
    {
        var item = ILCreateFromPath(path);
        if (item == IntPtr.Zero) throw new IOException("Файл недоступен.");
        try { Marshal.ThrowExceptionForHR(SHOpenFolderAndSelectItems(item, 0, IntPtr.Zero, 0)); }
        finally { ILFree(item); }
    }

    [DllImport("shell32.dll", EntryPoint = "ILCreateFromPathW", CharSet = CharSet.Unicode)]
    private static extern IntPtr ILCreateFromPath(string path);

    [DllImport("shell32.dll")]
    private static extern int SHOpenFolderAndSelectItems(IntPtr folder, uint count, IntPtr items, uint flags);

    [DllImport("shell32.dll")]
    private static extern void ILFree(IntPtr item);
}
