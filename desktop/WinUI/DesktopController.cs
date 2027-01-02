using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Runtime.CompilerServices;
using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Microsoft.Windows.Storage.Pickers;
using System.Runtime.InteropServices.WindowsRuntime;
using Windows.Graphics.Imaging;

namespace MediaChat;

internal sealed class DesktopController : INotifyPropertyChanged
{
    private static readonly TimeSpan RegularInterval = TimeSpan.FromMinutes(30);
    private const string OriginVariable = "MEDIA_CHAT_URL";
    private readonly MainWindow window;
    private readonly string storageRoot;
    private readonly DispatcherQueueTimer timer;
    private readonly DispatcherQueueTimer gameTimer;
    private readonly DispatcherQueueTimer profileTimer;
    private readonly CancellationTokenSource lifetime = new();
    private readonly SemaphoreSlim dialogs = new(1);
    private Api api;
    private Storage storage;
    private Installer installer;
    private Broker broker;
    private MetricsClient metricsClient;
    private string deviceId;
    private SelfUpdateManager selfUpdater;
    private DesktopPreferences preferences;
    private CancellationTokenSource telemetryLifetime;
    private CancellationTokenSource packEventsLifetime;
    private CancellationTokenSource originLifetime;
    private CancellationTokenSource selectionLifetime;
    private CancellationTokenSource active;
    private TaskCompletionSource activeCompletion;
    private NativeTray tray;
    private Session session;
    private BrokerConfig brokerConfig;
    private Profile selectedProfile;
    private LauncherOption selectedLauncher;
    private bool replacingLaunchers;
    private bool replacingProfiles;
    private bool exiting;
    private bool closed;
    private bool started;
    private bool switchingOrigin;
    private bool serverReady;
    private bool authenticated;
    private bool settingsOpen;
    private bool backgroundServiceEnabled;
    private bool configuringBackgroundService;
    private bool checkingUpdates;
    private string deferredPackFolder;
    private bool deferredNotified;
    private string deferredMediaChatFolder;
    private bool deferredMediaChatNotified;
    private bool observingGame;
    private bool gameRunning;
    private bool selectedGameRunning;
    private string launchedGameFolder;
    private bool packPublished;
    private bool packCheckPending;
    private bool packCheckQueued;
    private readonly HashSet<string> reportedPackInstalls = new(StringComparer.Ordinal);
    private bool packUpdateAvailable;
    private bool buildInstalled;
    private bool mediaChatCheckPending;
    private bool mediaChatCheckQueued;
    private bool mediaChatUpdateAvailable;
    private string availableAppVersion;
    private string updateSelectionFolder;
    private bool mediaChatInstalled;
    private string recommendedNeoForgeVersion = PackArchive.NeoForgeVersion;
    private LoaderCompatibilityResult loaderCompatibility;
    private int accountGeneration;
    private int avatarGeneration;
    private bool avatarLoading;
    private (string custom, string skin) avatarSource;
    private int nameStyleRevision;
    private bool refreshingProfile;
    private bool profileRefreshQueued;
    private long nextProfileRefresh;
    private string status = "";
    private string serverError = "";
    private string connectionStatus = "";
    private string updateNotice;
    private string accountName = DesktopUiText.Translate("Вход не выполнен", "Not signed in");
    private string accountHandle = "";
    private string accountMinecraftName = "";
    private string chatNameStyle = "minecraft";
    private string accountId = "";
    private string buildStatus = DesktopUiText.Translate("Сборка не выбрана", "No modpack selected");
    private string packName = "";
    private string mediaChatStatus = DesktopUiText.Translate("Инстанс не выбран", "No instance selected");
    private string javaStatus = "";
    private string javaCatalogStatus = "";
    private string installedJavaStatus = "";
    private (string ru, string en)? accountFallbackName = ("Вход не выполнен", "Not signed in");
    private (string ru, string en)? connectionStatusText;
    private (string ru, string en)? serverErrorText;
    private (string ru, string en)? updateNoticeText;
    private (string ru, string en)? buildStatusText = ("Сборка не выбрана", "No modpack selected");
    private (string ru, string en)? mediaChatStatusText = ("Инстанс не выбран", "No instance selected");
    private (string ru, string en)? javaCatalogStatusText;
    private (string ru, string en)? installedJavaStatusText;
    private bool loadingJavaCatalog;
    private CancellationTokenSource javaScan;
    private JavaRelease selectedJavaRelease;
    private string avatarInitials = "?";
    private ImageSource customAvatar;
    private ImageSource minecraftHead;
    private (uint color, int position)[] accountNameColors = [];
    private bool progressVisible;
    private bool progressIndeterminate = true;
    private double progressPercent;
    private string progressDetail = "";
    private long lastProgressTickMs;
    private int lastProgressItems = -1;
    private bool lastProgressIndeterminate = true;

    internal DesktopController(MainWindow window, string storageRoot = null, string origin = null)
    {
        this.window = window;
        this.storageRoot = storageRoot ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MediaChat", "Desktop");
        DesktopUiText.Language = Storage.PreferredLanguage(this.storageRoot);
        accountName = T("Вход не выполнен", "Not signed in");
        buildStatus = T("Сборка не выбрана", "No modpack selected");
        mediaChatStatus = T("Инстанс не выбран", "No instance selected");
        timer = window.DispatcherQueue.CreateTimer();
        timer.Interval = RegularInterval;
        timer.Tick += async (_, _) => await CheckScheduledUpdatesAsync();
        gameTimer = window.DispatcherQueue.CreateTimer();
        gameTimer.Interval = TimeSpan.FromSeconds(2);
        gameTimer.Tick += async (_, _) => await ObserveGameAsync();
        profileTimer = window.DispatcherQueue.CreateTimer();
        profileTimer.Interval = TimeSpan.FromMinutes(1);
        profileTimer.Tick += async (_, _) => await RefreshProfileAsync();
        var configured = origin ?? Environment.GetEnvironmentVariable(OriginVariable) ?? Storage.PreferredOrigin(this.storageRoot);
        string normalized = null;
        if (configured != null)
        {
            try { normalized = NormalizeServerAddress(configured); }
            catch (InvalidDataException ex)
            {
                serverErrorText = null;
                ServerError = ex.Message;
            }
        }
        HasConfiguredOrigin = normalized != null;
        Connect(normalized);
    }

    public event PropertyChangedEventHandler PropertyChanged;
    public string Language => DesktopUiText.Language;
    public string L(string russian, string english, string language) => language == "en" ? english : russian;
    private static string T(string russian, string english) => DesktopUiText.Translate(russian, english);

    public async Task SetLanguageAsync(string language)
    {
        if (language is not ("ru" or "en") || language == Language || !IsReady) return;
        try { await Task.Run(() => storage.RememberLanguage(language)); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Status = T("Не удалось сохранить язык приложения.", "Could not save the application language.");
            return;
        }
        DesktopUiText.Language = language;
        Status = "";
        RefreshLocalizedText();
        Changed(nameof(Language));
        RefreshState();
    }

    private void RefreshLocalizedText()
    {
        if (accountFallbackName is { } accountFallback) AccountName = T(accountFallback.ru, accountFallback.en);
        if (connectionStatusText is { } conn) ConnectionStatus = T(conn.ru, conn.en);
        if (serverErrorText is { } err) ServerError = T(err.ru, err.en);
        if (updateNoticeText is { } notice) updateNotice = T(notice.ru, notice.en);
        if (buildStatusText is { } build) BuildStatus = T(build.ru, build.en);
        if (mediaChatStatusText is { } mod) MediaChatStatus = T(mod.ru, mod.en);
        if (javaCatalogStatusText is { } catalog) JavaCatalogStatus = T(catalog.ru, catalog.en);
        if (installedJavaStatusText is { } installed) InstalledJavaStatus = T(installed.ru, installed.en);
        if (IsAuthenticated && !IsBusy)
            tray?.SetStatus(Automatic || AutomaticMediaChat ? T("автообновление включено", "auto-update enabled") : null);
    }

    private static string CanonicalNameStyle(string style) => style == "display" ? "display" : "minecraft";

    public Task SetChatNameStyleAsync(string style) => !IsAuthenticated || !IsReady ||
        style is not ("minecraft" or "display") || style == ChatNameStyle ? Task.CompletedTask :
        RunAsync(T("Сохраняем показ имени в Minecraft...", "Saving your Minecraft name preference..."), async ct =>
        {
            nameStyleRevision++;
            try
            {
                var preference = await api.UpdateChatNamePreference(session.Token, style, ct);
                ChatNameStyle = CanonicalNameStyle(preference.nameStyle);
                return T("Настройка имени сохранена.", "Name preference saved.");
            }
            finally { nameStyleRevision++; }
        });
    internal bool HasConfiguredOrigin { get; private set; }
    public string Origin => api.Origin;
    public string ServerError { get => serverError; private set => Set(ref serverError, value); }
    public string ConnectionStatus { get => connectionStatus; private set => Set(ref connectionStatus, value); }
    public bool ServerReady => serverReady;
    public bool IsAuthenticated => serverReady && authenticated;
    public string Status { get => status; private set => Set(ref status, value); }
    public string AccountName { get => accountName; private set => Set(ref accountName, value); }
    public string AccountHandle { get => accountHandle; private set => Set(ref accountHandle, value); }
    public string AccountMinecraftName { get => accountMinecraftName; private set => Set(ref accountMinecraftName, value); }
    public string ChatNameStyle { get => chatNameStyle; private set => Set(ref chatNameStyle, value); }
    public string AccountId { get => accountId; private set => Set(ref accountId, value); }
    public string BuildStatus { get => buildStatus; private set => Set(ref buildStatus, value); }
    public string PackName { get => packName; private set => Set(ref packName, value); }
    public string MediaChatStatus { get => mediaChatStatus; private set => Set(ref mediaChatStatus, value); }
    public string JavaStatus { get => javaStatus; private set => Set(ref javaStatus, value); }
    public string JavaCatalogStatus { get => javaCatalogStatus; private set => Set(ref javaCatalogStatus, value); }
    public string InstalledJavaStatus { get => installedJavaStatus; private set => Set(ref installedJavaStatus, value); }
    public string AvatarInitials { get => avatarInitials; private set => Set(ref avatarInitials, value); }
    internal (uint color, int position)[] AccountNameColors => accountNameColors;
    public ImageSource Avatar => customAvatar ?? MinecraftHead;
    public ImageSource MinecraftHead
    {
        get => minecraftHead;
        private set
        {
            Set(ref minecraftHead, value);
            Changed(nameof(MinecraftHeadPlaceholder));
            if (customAvatar == null) Changed(nameof(Avatar));
        }
    }
    public Visibility MinecraftHeadPlaceholder => MinecraftHead == null ? Visibility.Visible : Visibility.Collapsed;
    public string LoginLabel => IsAuthenticated ? T("Выйти из аккаунта", "Sign out") : T("Войти в аккаунт", "Sign in");
    public ObservableCollection<Profile> Profiles { get; } = new();
    public ObservableCollection<LauncherOption> Launchers { get; } = new();
    public ObservableCollection<JavaRelease> JavaReleases { get; } = new();
    public ObservableCollection<InstalledJava> InstalledJavaRuntimes { get; } = new();
    public JavaRelease SelectedJavaRelease
    {
        get => selectedJavaRelease;
        set
        {
            if (Equals(selectedJavaRelease, value)) return;
            Set(ref selectedJavaRelease, value);
            Changed(nameof(CanInstallJava));
        }
    }
    public LauncherOption SelectedLauncher { get => selectedLauncher; private set => Set(ref selectedLauncher, value); }
    public Profile SelectedProfile
    {
        get => selectedProfile;
        set
        {
            if (replacingProfiles || value == selectedProfile) return;
            SelectProfile(value);
        }
    }
    public string SelectedPath => SelectedProfile?.Folder ?? "";
    public bool ShowLoaderNotice => IsAuthenticated && SelectedProfile != null && loaderCompatibility?.NeedsWarning == true;
    public bool IsLoaderMismatch => loaderCompatibility?.IsMismatch == true;
    public string LoaderNoticeTitle => loaderCompatibility?.Title ?? "";
    public string LoaderNoticeMessage => loaderCompatibility?.Message ?? "";
    public InfoBarSeverity LoaderNoticeSeverity => IsLoaderMismatch ? InfoBarSeverity.Warning : InfoBarSeverity.Informational;
    public bool IsBusy => active != null;
    public bool HasProgress => IsBusy && progressVisible;
    public bool IsProgressIndeterminate => progressIndeterminate;
    public double ProgressPercent => progressPercent;
    public string ProgressDetail => progressDetail;
    public bool IsReady => !IsBusy && !exiting && !switchingOrigin;
    public bool CanApplyOrigin => !exiting && !switchingOrigin;
    public LauncherArchiveFormat LauncherArchiveFormat => LauncherFormats.ForLauncher(SelectedLauncher);
    public bool IsPrismLauncher => LauncherArchiveFormat == LauncherArchiveFormat.PrismZip;
    private bool IsInstanceLauncher => IsPrismLauncher || LauncherArchiveFormat == LauncherArchiveFormat.MultiMcZip;
    public bool SupportsArchiveExport => LauncherArchiveFormat is LauncherArchiveFormat.MultiMcZip or LauncherArchiveFormat.ModrinthMrpack;
    public bool CanExportArchive => IsAuthenticated && IsReady && SupportsArchiveExport;
    public bool ShowsDirectFolderFallbackHint => IsAuthenticated && SelectedLauncher != null &&
        LauncherArchiveFormat == LauncherArchiveFormat.None;
    public string ExportArchiveLabel => LauncherArchiveFormat switch
    {
        LauncherArchiveFormat.MultiMcZip => T("Создать архив для MultiMC (.zip)", "Create archive for MultiMC (.zip)"),
        LauncherArchiveFormat.ModrinthMrpack => T("Создать архив для Modrinth (.mrpack)", "Create archive for Modrinth (.mrpack)"),
        _ => T("Создать архив", "Create archive")
    };
    public string ExportArchiveHint => LauncherArchiveFormat switch
    {
        LauncherArchiveFormat.MultiMcZip => T(
            "MediaChat соберет полный ZIP-архив для MultiMC, откроет его папку и покажет инструкцию по импорту.",
            "MediaChat will build a complete ZIP archive for MultiMC, open its folder, and show import instructions."),
        LauncherArchiveFormat.ModrinthMrpack => T(
            "MediaChat соберет полный архив .mrpack для Modrinth App, откроет его папку и покажет инструкцию по импорту.",
            "MediaChat will build a complete .mrpack archive for Modrinth App, open its folder, and show import instructions."),
        _ => ""
    };
    public bool CanImportPrism => IsAuthenticated && IsReady && IsPrismLauncher;
    public string PrismImportLabel => T("Создать в ", "Create in ") + (SelectedLauncher?.Name ?? "Prism Launcher");
    public bool CanBrowseProfile => IsAuthenticated && IsReady;
    public bool CanInstallJava => IsReady && SelectedJavaRelease != null;
    public bool CanPlay => IsAuthenticated && IsReady && SelectedLauncher != null && (!IsInstanceLauncher || SelectedProfile?.InstanceId != null);
    public bool CanInstall => IsAuthenticated && IsReady && SelectedProfile != null;
    public bool CanConfigureMediaChat => IsAuthenticated && IsReady && SelectedProfile != null;
    public bool CanConfigureOptional => CanInstall && !selectedGameRunning;
    public bool CanToggleAutomatic => IsAuthenticated && IsReady;
    public bool CanToggleAutomaticMediaChat => IsAuthenticated && IsReady;
    public bool CanUpdateApp => ServerReady && IsReady;
    public bool CanToggleAutomaticApp => ServerReady && IsReady && selfUpdater.HasTrustedKeys;
    public bool Automatic => preferences.AutomaticPackUpdates ?? (session?.Folder == null || session.Automatic);
    public string AutomaticLabel => T("Автоматически обновлять сборку", "Automatically update modpack");
    public bool AutomaticMediaChat => preferences.AutomaticMediaChatUpdates ?? true;
    public string AutomaticMediaChatLabel => T("Автоматически обновлять мод MediaChat", "Automatically update MediaChat mod");
    public bool AllowLivePacks => preferences.AllowLivePacks;
    public bool IsGameRunning => gameRunning;
    public bool HasPackUpdate => packUpdateAvailable;
    public bool HasMediaChatUpdate => mediaChatUpdateAvailable;
    public bool HasAppUpdate => availableAppVersion != null;
    public string PackActionLabel => packUpdateAvailable ? T("Обновить", "Update")
        : managedPack || buildInstalled ? T("Проверить файлы", "Verify files") : T("Установить", "Install");
    internal enum PlayCommand { Running, SelectPack, Resume, Repair, Install, Update, Play, SelectLauncher }
    internal PlayCommand PrimaryCommand => IsGameRunning ? PlayCommand.Running : SelectedProfile == null ? PlayCommand.SelectPack :
        retryPack ? PlayCommand.Resume : !buildInstalled ? (managedPack ? PlayCommand.Repair : PlayCommand.Install) :
        packUpdateAvailable ? PlayCommand.Update : CanPlay ? PlayCommand.Play : PlayCommand.SelectLauncher;
    public string PrimaryAction => PrimaryCommand switch
    {
        PlayCommand.Running => T("Игра запущена", "Game running"),
        PlayCommand.SelectPack => T("Выбрать сборку", "Select a modpack"),
        PlayCommand.Resume => T("Продолжить загрузку", "Resume download"),
        PlayCommand.Repair => T("Проверить сборку", "Verify modpack"),
        PlayCommand.Install => T("Установить сборку", "Install modpack"),
        PlayCommand.Update => T("Обновить сборку", "Update modpack"),
        PlayCommand.Play => T("Играть", "Play"),
        _ => T("Выбрать лаунчер", "Select a launcher")
    };
    private bool retryPack;
    private bool retryRepair;
    private bool managedPack;
    public string PackFailure { get; private set; } = "";
    internal bool CanRepairPack => managedPack && !packUpdateAvailable;
    public string MediaChatActionLabel => mediaChatUpdateAvailable ? T("Обновить", "Update")
        : mediaChatInstalled ? T("Проверить файл", "Verify file") : T("Установить", "Install");
    public string AppUpdateActionLabel => HasAppUpdate ? T("Обновить", "Update") : T("Проверить обновления", "Check for updates");
    public bool AutomaticAppUpdates => preferences.AutomaticAppUpdates;
    public string ApplicationLocation => Environment.ProcessPath;
    public bool BackgroundServiceEnabled => backgroundServiceEnabled;
    public bool CanConfigureBackgroundService => DesktopInstallation.IsInstalled() && !configuringBackgroundService && !exiting;
    public bool CanClearLauncher => IsReady && preferences.LauncherExe != null;
    public string AppVersion
    {
        get
        {
            var version = typeof(DesktopController).Assembly.GetName().Version;
            var mode = selfUpdater.HasTrustedKeys
                ? (AutomaticAppUpdates
                    ? T("подписанные обновления устанавливаются автоматически", "signed updates install automatically")
                    : T("доступны подписанные обновления", "signed updates are available"))
                : T("обновления отключены (нет доверенного ключа)", "updates disabled (no trusted key)");
            var available = HasAppUpdate ? T($" Доступна версия {availableAppVersion}.", $" Version {availableAppVersion} is available.") : "";
            return T($"Версия приложения {version} ({mode}).", $"App version {version} ({mode}).") + available + (updateNotice == null ? "" : " " + updateNotice);
        }
    }
    internal SelfUpdateStatus? LastSelfUpdateStatus { get; private set; }
    internal bool SettingsOpen
    {
        get => settingsOpen;
        set => settingsOpen = value;
    }

    private bool SameFolder => session?.Folder != null && EqualPath(SelectedPath, session.Folder);
    private XamlRoot Root => window.InteractionRoot.XamlRoot;

    private static bool EqualPath(string first, string second) =>
        string.Equals(first, second, StringComparison.OrdinalIgnoreCase);

    private void Changed([CallerMemberName] string property = null) =>
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(property));

    private void Set<T>(ref T field, T value, [CallerMemberName] string property = null)
    {
        if (EqualityComparer<T>.Default.Equals(field, value)) return;
        field = value;
        Changed(property);
    }

    private void RefreshState()
    {
        Changed(nameof(IsBusy));
        Changed(nameof(HasProgress));
        Changed(nameof(IsProgressIndeterminate));
        Changed(nameof(ProgressPercent));
        Changed(nameof(ProgressDetail));
        Changed(nameof(IsReady));
        Changed(nameof(CanApplyOrigin));
        Changed(nameof(LauncherArchiveFormat));
        Changed(nameof(IsPrismLauncher));
        Changed(nameof(SupportsArchiveExport));
        Changed(nameof(CanExportArchive));
        Changed(nameof(ShowsDirectFolderFallbackHint));
        Changed(nameof(ExportArchiveLabel));
        Changed(nameof(ExportArchiveHint));
        Changed(nameof(CanImportPrism));
        Changed(nameof(PrismImportLabel));
        Changed(nameof(CanBrowseProfile));
        Changed(nameof(CanInstallJava));
        Changed(nameof(LoginLabel));
        Changed(nameof(IsAuthenticated));
        Changed(nameof(CanPlay));
        Changed(nameof(PrimaryAction));
        Changed(nameof(CanInstall));
        Changed(nameof(CanConfigureMediaChat));
        Changed(nameof(CanConfigureOptional));
        Changed(nameof(CanToggleAutomatic));
        Changed(nameof(CanToggleAutomaticMediaChat));
        Changed(nameof(CanToggleAutomaticApp));
        Changed(nameof(CanUpdateApp));
        Changed(nameof(CanClearLauncher));
        Changed(nameof(Automatic));
        Changed(nameof(AutomaticLabel));
        Changed(nameof(AutomaticMediaChat));
        Changed(nameof(AutomaticMediaChatLabel));
        Changed(nameof(PackActionLabel));
        Changed(nameof(MediaChatActionLabel));
        Changed(nameof(AppUpdateActionLabel));
        Changed(nameof(AllowLivePacks));
        Changed(nameof(AutomaticAppUpdates));
        Changed(nameof(AppVersion));
        Changed(nameof(ShowLoaderNotice));
        Changed(nameof(IsLoaderMismatch));
        Changed(nameof(LoaderNoticeTitle));
        Changed(nameof(LoaderNoticeMessage));
        Changed(nameof(LoaderNoticeSeverity));
        var shouldCheck = !exiting && ServerReady && selfUpdater.HasTrustedKeys;
        if (shouldCheck && !timer.IsRunning) timer.Start();
        if (!shouldCheck) timer.Stop();
        var watchGame = !exiting && IsAuthenticated &&
            (SelectedProfile != null || session?.Folder != null || launchedGameFolder != null || deferredMediaChatFolder != null);
        if (watchGame && !gameTimer.IsRunning) gameTimer.Start();
        if (!watchGame)
        {
            gameTimer.Stop();
            SetGameRunning(false, false);
        }
        QueuePackCheck();
        QueueMediaChatCheck();
    }

    private void Connect(string origin)
    {
        api = new Api(origin);
        storage = new Storage(storageRoot, api.Origin);
        deviceId = null;
        try { preferences = storage.LoadPreferences(automaticAppUpdatesForNew: true); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or CryptographicException or SerializationException)
        { preferences = new DesktopPreferences(); }
        originLifetime = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        var connection = api;
        var token = originLifetime.Token;
        broker = new Broker((server, nonce, ct) =>
        {
            var current = Volatile.Read(ref session);
            if (current == null || token.IsCancellationRequested || !Volatile.Read(ref serverReady))
                throw new InvalidOperationException(T("Войдите в MediaChat в приложении.", "Sign in to MediaChat in the app."));
            return connection.BrokerCode(current.Token, server, nonce, ct);
        });
        installer = new Installer(storage, api);
        metricsClient = new MetricsClient(api.Origin);
        selfUpdater = new SelfUpdateManager(api.Origin, storage.UpdaterRoot,
            typeof(DesktopController).Assembly.GetName().Version, sharedCache: WindowsBackgroundService.CacheDirectory);
    }

    private void Disconnect()
    {
        StopPackEvents();
        SetAvailableAppVersion(null);
        originLifetime.Cancel();
        selectionLifetime?.Cancel();
        selectionLifetime?.Dispose();
        selectionLifetime = null;
        broker.Dispose();
        metricsClient.Dispose();
        selfUpdater.Dispose();
        api.Dispose();
        originLifetime.Dispose();
    }

    internal async Task StartAsync()
    {
        if (started || exiting) return;
        started = true;
        Set(ref backgroundServiceEnabled, WindowsBackgroundService.IsEnabled, nameof(BackgroundServiceEnabled));
        var handle = WinRT.Interop.WindowNative.GetWindowHandle(window);
        tray = new NativeTray(handle, window.DispatcherQueue, Restore, () =>
        {
            Restore();
            window.ShowSettings();
        }, Exit, Hide, () => BackgroundServiceEnabled && !settingsOpen && !exiting);
        tray.SetStatus(null);
        window.AppWindow.Closing += (_, args) =>
        {
            if (exiting && active == null) return;
            if (!exiting && (!BackgroundServiceEnabled || !tray.Available))
            {
                if (active == null)
                {
                    DisposeOnClose();
                    return;
                }
                args.Cancel = true;
                Exit();
                return;
            }
            args.Cancel = true;
            if (!exiting) window.DispatcherQueue.TryEnqueue(Hide);
        };
        window.Closed += (_, _) => DisposeOnClose();
        if (!Program.Background && DesktopInstallation.IsInstalled() && !WindowsBackgroundService.IsInstalled &&
            DesktopInstallation.ClaimBackgroundSetup()) await SetBackgroundServiceAsync(true);
        if (exiting) return;
        if (HasConfiguredOrigin || await HasSavedSessionAsync())
        {
            if (CanApplyOrigin && !ServerReady) await VerifyOriginAsync(Origin, remember: false);
        }
        if (!ServerReady && IsReady) await DiscoverLaunchersAsync();
    }

    private async Task<bool> HasSavedSessionAsync()
    {
        var current = storage;
        try { return await Task.Run(current.Load) != null; }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or CryptographicException or
            FormatException or ArgumentException or SerializationException) { return false; }
    }

    internal static string NormalizeServerAddress(string address)
    {
        var value = address?.Trim();
        if (string.IsNullOrEmpty(value) || value.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
            throw new InvalidDataException(T("Укажите домен или IP-адрес сервера MediaChat.", "Enter the MediaChat server domain or IP address."));
        if (value.Contains("://", StringComparison.Ordinal)) return Api.NormalizeOrigin(value);
        if (IPAddress.TryParse(value, out var ip) && ip.AddressFamily == AddressFamily.InterNetworkV6)
            value = "[" + value + "]";
        var secure = Api.NormalizeOrigin("https://" + value);
        return new Uri(secure).IsLoopback ? Api.NormalizeOrigin("http://" + value) : secure;
    }

    internal async Task ApplyOriginAsync(string address)
    {
        if (!CanApplyOrigin) return;
        serverErrorText = null;
        ServerError = "";
        string next;
        try { next = NormalizeServerAddress(address); }
        catch (Exception ex) when (ex is IOException or InvalidDataException or ArgumentException)
        {
            serverErrorText = null;
            ServerError = ex.Message;
            return;
        }
        await VerifyOriginAsync(next, remember: true);
    }

    private async Task VerifyOriginAsync(string next, bool remember)
    {
        var sameOrigin = EqualPath(next, Origin);
        var previousStatus = ConnectionStatus;
        var previousStatusText = connectionStatusText;
        var verified = false;
        switchingOrigin = true;
        serverErrorText = null;
        ServerError = "";
        connectionStatusText = ("Проверяем сервер MediaChat...", "Checking MediaChat server...");
        ConnectionStatus = T(connectionStatusText.Value.ru, connectionStatusText.Value.en);
        RefreshState();
        try
        {
            string version;
            try
            {
                version = await CheckHealthAsync(next, lifetime.Token);
                verified = true;
                if (exiting) return;
                if (remember) await Task.Run(() => storage.RememberOrigin(next), lifetime.Token);
            }
            catch (OperationCanceledException) when (exiting) { return; }
            catch (Exception ex) when (ex is HttpRequestException or IOException or UnauthorizedAccessException or
                InvalidDataException or OperationCanceledException or ApiError or JsonException)
            {
                if (exiting) return;
                if (sameOrigin && !verified) SetServerReady(false);
                connectionStatusText = ServerReady ? previousStatusText : null;
                ConnectionStatus = ServerReady ? previousStatus : "";
                switch (ex)
                {
                    case ApiError or JsonException:
                        serverErrorText = ("Сервер не подтвердил, что это MediaChat.", "The server did not confirm that it is MediaChat.");
                        ServerError = T(serverErrorText.Value.ru, serverErrorText.Value.en);
                        break;
                    case OperationCanceledException:
                        serverErrorText = ("Сервер MediaChat не ответил вовремя.", "The MediaChat server did not respond in time.");
                        ServerError = T(serverErrorText.Value.ru, serverErrorText.Value.en);
                        break;
                    case HttpRequestException:
                        serverErrorText = ("Не удалось подключиться к серверу MediaChat.", "Could not connect to the MediaChat server.");
                        ServerError = T(serverErrorText.Value.ru, serverErrorText.Value.en);
                        break;
                    default:
                        serverErrorText = null;
                        ServerError = ex.Message;
                        break;
                }
                return;
            }
            if (exiting) return;
            if (!sameOrigin)
            {
                Status = T("Переключаем сервер...", "Switching server...");
                if (IsBusy)
                {
                    var previous = activeCompletion.Task;
                    Cancel();
                    await previous;
                }
                if (exiting) return;
                if (Environment.GetEnvironmentVariable(OriginVariable) != null)
                    Environment.SetEnvironmentVariable(OriginVariable, next, EnvironmentVariableTarget.Process);
                Disconnect();
                session = null;
                brokerConfig = null;
                SetAccount(null);
                updateNoticeText = null;
                updateNotice = null;
                LastSelfUpdateStatus = null;
                recommendedNeoForgeVersion = PackArchive.NeoForgeVersion;
                SetLoaderCompatibility(null);
                ResetDeferral();
                ResetMediaChatDeferral();
                Connect(next);
                ReplaceLaunchers(Array.Empty<LauncherOption>(), null);
                ReplaceProfiles(Array.Empty<Profile>(), null);
            }
            HasConfiguredOrigin = true;
            Changed(nameof(Origin));
            SetServerReady(true);
            connectionStatusText = ($"Сервер MediaChat подключен. Версия {version}.", $"MediaChat server connected. Version {version}.");
            ConnectionStatus = T(connectionStatusText.Value.ru, connectionStatusText.Value.en);
            if (!authenticated && !IsBusy) await BootstrapAsync();
        }
        finally
        {
            switchingOrigin = false;
            if (!exiting) RefreshState();
        }
    }

    private static async Task<string> CheckHealthAsync(string origin, CancellationToken ct)
    {
        using var candidate = new Api(origin);
        using var health = JsonDocument.Parse(await candidate.HealthDocument(ct));
        var value = health.RootElement;
        if (value.ValueKind == JsonValueKind.Object &&
            value.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.True &&
            value.TryGetProperty("version", out var version) && version.ValueKind == JsonValueKind.String &&
            version.GetString() is { Length: > 0 and <= 32 } number &&
            number.All(c => c == '.' || c is >= '0' and <= '9') && Version.TryParse(number, out _))
            return number;
        throw new InvalidDataException(T("Сервер не подтвердил, что это MediaChat.", "The server did not confirm that it is MediaChat."));
    }

    private void SetServerReady(bool ready)
    {
        if (serverReady == ready) return;
        serverReady = ready;
        RefreshPackEvents();
        RefreshState();
        Changed(nameof(ServerReady));
        if (authenticated) RefreshSelection();
    }

    private async Task BootstrapAsync()
    {
        await RunAsync(T("Проверяем сеанс...", "Checking session..."), InitializeAsync, originSwitch: true);
        if (AutomaticAppUpdates && !settingsOpen) await CheckScheduledUpdatesAsync(originSwitch: true);
        else _ = CheckScheduledUpdatesAsync(originSwitch: true);
    }

    private async Task<string> InitializeAsync(CancellationToken ct)
    {
        await RefreshLaunchersAsync(ct);
        var restored = await Task.Run(() =>
        {
            selfUpdater.CleanupOldHelpers();
            return selfUpdater.LoadState();
        }, ct);
        updateNoticeText = restored?.lastStatus == "rolled_back"
            ? ("Предыдущее обновление было отменено (выполнен откат).", "The previous update was rolled back.")
            : null;
        updateNotice = updateNoticeText is { } notice ? T(notice.ru, notice.en) : null;
        try { session = await Task.Run(storage.Load, ct); }
        catch (Exception ex) when (ex is CryptographicException or IOException or FormatException or ArgumentException or SerializationException)
        { return T("Сохраненный сеанс поврежден или недоступен. Войдите заново.", "The saved session is corrupted or unavailable. Please sign in again."); }
        if (session == null) return T("Для установки модов войдите в аккаунт MediaChat.", "Sign in to your MediaChat account to install mods.");
        accountFallbackName = ("Сохраненный сеанс", "Saved session");
        AccountName = T(accountFallbackName.Value.ru, accountFallbackName.Value.en);
        var account = await api.Me(session.Token, ct);
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(account.id))
            throw new InvalidDataException(T("Сервер не подтвердил сохраненный сеанс.", "The server did not verify the saved session."));
        SetAccount(account);
        await LoadInstancesAsync(preferences.InstanceFolder ?? session.Folder, ct);
        if (session.Folder != null && !Directory.Exists(session.Folder))
        {
            var saveError = await DisableAutomaticAsync();
            return T("Папка сборки недоступна. ", "Modpack folder is unavailable. ") + (saveError ?? T("Автообновление выключено.", "Auto-update disabled."));
        }
        tray?.SetStatus(Automatic || AutomaticMediaChat ? T("автообновление включено", "auto-update enabled") : null);
        return Automatic ? T("Автоматическое обновление сборки включено.", "Automatic modpack updates are enabled.") : T("Обновление только по вашей команде.", "Updates run only on request.");
    }

    internal Task AuthenticateAsync() => !ServerReady ? Task.CompletedTask :
        RunAsync(IsAuthenticated ? T("Выходим...", "Signing out...") : T("Открываем браузер...", "Opening browser..."), AuthenticateCoreAsync);

    private async Task<string> AuthenticateCoreAsync(CancellationToken ct)
    {
        if (!IsAuthenticated)
        {
            var result = await api.SignIn((url, code) =>
            {
                Status = T("Подтвердите вход в браузере. Код ", "Confirm sign-in in your browser. Code ") + code;
                if (!StartProcess(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true }))
                    throw new InvalidOperationException(T("Не удалось открыть браузер.", "Could not open the browser."));
            }, ct);
            ct.ThrowIfCancellationRequested();
            var signed = new Session { Token = result.token };
            await Task.Run(() => storage.Remember(signed), ct);
            session = signed;
            SetAccount(result.user);
            await LoadInstancesAsync(preferences.InstanceFolder, ct);
            return T("Вход выполнен.", "Signed in.");
        }

        var old = session;
        if (brokerConfig?.trustedServers?.Length > 0)
        {
            try { await api.RevokeBroker(old.Token, ct); }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            { return T("Не удалось отозвать игровые сеансы. Выход не выполнен: ", "Could not revoke game sessions. Sign-out cancelled: ") + ex.Message; }
        }
        await Task.Run(() =>
        {
            broker.Remove(old.Folder);
            storage.Forget();
        }, ct);
        ClearSession();
        try { await api.Logout(old.Token, ct); }
        catch (ApiError ex) when (ex.Status == HttpStatusCode.Unauthorized) { }
        catch (Exception) when (!ct.IsCancellationRequested)
        { return T("Локальный сеанс удален. Сервер не подтвердил выход. Отзовите сеанс на сайте.", "Local session removed. The server did not confirm sign-out. Revoke the session on the website."); }
        return T("Вы вышли из аккаунта. Обновления остановлены.", "Signed out. Updates stopped.");
    }

    private void ClearSession()
    {
        session = null;
        brokerConfig = null;
        SetAccount(null);
        recommendedNeoForgeVersion = PackArchive.NeoForgeVersion;
        SetLoaderCompatibility(null);
        ResetDeferral();
        ResetMediaChatDeferral();
        tray?.SetStatus(null);
        ReplaceProfiles(Array.Empty<Profile>(), null);
    }

    private void SetAccount(Account account)
    {
        accountGeneration++;
        authenticated = !string.IsNullOrWhiteSpace(account?.id);
        if (!authenticated) launchedGameFolder = null;
        Set(ref customAvatar, null, nameof(Avatar));
        MinecraftHead = null;
        avatarSource = default;
        avatarGeneration++;
        avatarLoading = false;
        ChatNameStyle = CanonicalNameStyle(account?.chatNameStyle);
        nextProfileRefresh = 0;
        UpdateProfile(account);
        if (authenticated) profileTimer.Start();
        else profileTimer.Stop();
        telemetryLifetime?.Cancel();
        telemetryLifetime?.Dispose();
        telemetryLifetime = null;
        if (authenticated && session != null)
        {
            try { deviceId ??= storage.DeviceId(); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            telemetryLifetime = CancellationTokenSource.CreateLinkedTokenSource(originLifetime.Token);
            _ = DesktopTelemetry.RunAsync(metricsClient, session.Token, typeof(DesktopController).Assembly.GetName().Version.ToString(),
                deviceId, telemetryLifetime.Token);
        }
        else PackName = "";
        RefreshPackEvents();
        Changed(nameof(IsAuthenticated));
        Changed(nameof(LoginLabel));
    }

    internal async Task RefreshProfileAsync(bool force = false)
    {
        var current = session;
        if (exiting || switchingOrigin || !ServerReady || !IsAuthenticated || current == null) return;
        if (refreshingProfile)
        {
            profileRefreshQueued |= force;
            return;
        }
        if (!force && Environment.TickCount64 < nextProfileRefresh) return;
        var generation = accountGeneration;
        var styleRevision = nameStyleRevision;
        var ct = originLifetime.Token;
        refreshingProfile = true;
        nextProfileRefresh = Environment.TickCount64 + 5000;
        try
        {
            var account = await api.Me(current.Token, ct);
            if (!ct.IsCancellationRequested && generation == accountGeneration && account.id == AccountId)
            {
                UpdateProfile(account);
                if (styleRevision == nameStyleRevision)
                    ChatNameStyle = CanonicalNameStyle(account.chatNameStyle);
            }
        }
        catch (Exception ex) when (ex is HttpRequestException or ApiError or IOException or
            OperationCanceledException or SerializationException or ObjectDisposedException) { }
        finally
        {
            refreshingProfile = false;
            if (profileRefreshQueued)
            {
                profileRefreshQueued = false;
                _ = RefreshProfileAsync(force: true);
            }
        }
    }

    private void UpdateProfile(Account account)
    {
        if (account == null)
        {
            accountFallbackName = ("Вход не выполнен", "Not signed in");
            AccountName = T(accountFallbackName.Value.ru, accountFallbackName.Value.en);
        }
        else if (string.IsNullOrWhiteSpace(account.name))
        {
            accountFallbackName = ("Аккаунт MediaChat", "MediaChat account");
            AccountName = T(accountFallbackName.Value.ru, accountFallbackName.Value.en);
        }
        else
        {
            accountFallbackName = null;
            AccountName = account.name;
        }
        AccountHandle = string.IsNullOrWhiteSpace(account?.handle) ? "" : "@" + account.handle;
        AccountMinecraftName = account?.minecraftName ?? "";
        AccountId = account?.id ?? "";
        var colors = ParseNameColors(account?.nameColors);
        if (!accountNameColors.SequenceEqual(colors))
            Set(ref accountNameColors, colors, nameof(AccountNameColors));
        AvatarInitials = string.IsNullOrWhiteSpace(account?.name) ? "?" : string.Concat(
            account.name.Split((char[])null, StringSplitOptions.RemoveEmptyEntries).Take(2)
                .Select(word => StringInfo.GetNextTextElement(word).ToUpperInvariant()));
        var source = (custom: account?.avatarUrl, skin: account?.effectiveLook?.skin ?? account?.look?.skin);
        if (source == avatarSource && (avatarLoading ||
            (string.IsNullOrEmpty(source.custom) || customAvatar != null) &&
            (string.IsNullOrEmpty(source.skin) || MinecraftHead != null))) return;
        if (source.custom != avatarSource.custom) Set(ref customAvatar, null, nameof(Avatar));
        if (source.skin != avatarSource.skin) MinecraftHead = null;
        avatarSource = source;
        var generation = ++avatarGeneration;
        if (source == default || session == null)
        {
            avatarLoading = false;
            return;
        }
        _ = LoadAccountPicturesAsync(account, session.Token, generation, originLifetime.Token);
    }

    private static (uint color, int position)[] ParseNameColors(AccountNameColor[] source)
    {
        if (source is not { Length: > 0 and <= 7 }) return [];
        var colors = new (uint color, int position)[source.Length];
        var previous = -1;
        for (var i = 0; i < source.Length; i++)
        {
            if (source[i] is not { color: { Length: 7 } value, position: var position } || value[0] != '#' ||
                !uint.TryParse(value.AsSpan(1), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var color) ||
                position <= previous || position > 100)
                return [];
            colors[i] = (color, position);
            previous = position;
        }
        return colors[0].position == 0 && (colors.Length == 1 || previous == 100) ? colors : [];
    }

    private async Task LoadAccountPicturesAsync(Account account, string token, int generation, CancellationToken ct)
    {
        avatarLoading = true;
        try
        {
            await Task.WhenAll(
                !string.IsNullOrEmpty(account.avatarUrl) && customAvatar == null
                    ? LoadAvatarAsync(account, token, generation, ct) : Task.CompletedTask,
                !string.IsNullOrEmpty(avatarSource.skin) && MinecraftHead == null
                    ? LoadMinecraftHeadAsync(account, token, generation, ct) : Task.CompletedTask);
        }
        finally
        {
            if (generation == avatarGeneration) avatarLoading = false;
        }
    }

    private async Task LoadAvatarAsync(Account account, string token, int generation, CancellationToken ct)
    {
        try
        {
            var png = await api.Avatar(account, token, false, ct);
            if (png == null || ct.IsCancellationRequested || generation != avatarGeneration) return;
            using var data = new MemoryStream(png, false);
            using var source = data.AsRandomAccessStream();
            var picture = new BitmapImage { DecodePixelWidth = 128 };
            await picture.SetSourceAsync(source);
            if (!ct.IsCancellationRequested && generation == avatarGeneration)
                Set(ref customAvatar, picture, nameof(Avatar));
        }
        catch (Exception) { }
    }

    private async Task LoadMinecraftHeadAsync(Account account, string token, int generation, CancellationToken ct)
    {
        try
        {
            var png = await api.Skin(account, token, ct);
            if (png == null || ct.IsCancellationRequested || generation != avatarGeneration) return;
            using var stream = new MemoryStream(png, false);
            using var random = stream.AsRandomAccessStream();
            var decoder = await BitmapDecoder.CreateAsync(BitmapDecoder.PngDecoderId, random);
            var pixels = await decoder.GetPixelDataAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied,
                new BitmapTransform(), ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage);
            if (ct.IsCancellationRequested || generation != avatarGeneration) return;
            var skin = pixels.DetachPixelData();
            var face = new byte[8 * 8 * 4];
            for (var y = 0; y < 8; y++)
            for (var x = 0; x < 8; x++)
            {
                var entry = ((y + 8) * 64 + x + 8) * 4;
                var overlay = entry + 32 * 4;
                var destination = (y * 8 + x) * 4;
                var remaining = 255 - skin[overlay + 3];
                for (var channel = 0; channel < 4; channel++)
                    face[destination + channel] = (byte)(skin[overlay + channel] +
                        (skin[entry + channel] * remaining + 127) / 255);
            }
            const int scale = 5;
            const int size = 8 * scale;
            var enlarged = new byte[size * size * 4];
            for (var y = 0; y < size; y++)
            for (var x = 0; x < size; x++)
                Buffer.BlockCopy(face, (y / scale * 8 + x / scale) * 4, enlarged, (y * size + x) * 4, 4);
            var image = new WriteableBitmap(size, size);
            using var output = image.PixelBuffer.AsStream();
            output.Write(enlarged);
            image.Invalidate();
            MinecraftHead = image;
        }
        catch (Exception) { }
    }

    private void SelectProfile(Profile profile)
    {
        var changedFolder = !EqualPath(selectedProfile?.Folder, profile?.Folder);
        selectedProfile = profile;
        if (changedFolder)
        {
            SetPackAction(false, false);
            SetMediaChatAction(false, false);
            ResetMediaChatDeferral();
            SetGameRunning(gameRunning, false);
            SetLoaderCompatibility(null);
            RequestPackCheck();
            RequestMediaChatCheck();
        }
        Changed(nameof(SelectedProfile));
        Changed(nameof(SelectedPath));
        RefreshState();
        RefreshSelection();
    }

    private void RefreshSelection()
    {
        selectionLifetime?.Cancel();
        selectionLifetime?.Dispose();
        selectionLifetime = CancellationTokenSource.CreateLinkedTokenSource(originLifetime.Token);
        var ct = selectionLifetime.Token;
        var folder = SelectedProfile?.Folder;
        var current = session;
        var changedFolder = !EqualPath(updateSelectionFolder, folder);
        if (changedFolder)
        {
            updateSelectionFolder = folder;
            managedPack = false;
            retryPack = false;
            retryRepair = false;
            PackFailure = "";
            Changed(nameof(PackFailure));
            SetPackAction(false, false);
            SetMediaChatAction(false, false);
        }
        buildStatusText = IsAuthenticated && folder != null
            ? ("Проверяем сборку...", "Checking modpack...")
            : ("Сборка не выбрана", "No modpack selected");
        BuildStatus = T(buildStatusText.Value.ru, buildStatusText.Value.en);
        mediaChatStatusText = IsAuthenticated && folder != null
            ? ("Проверяем мод MediaChat...", "Checking MediaChat mod...")
            : ("Инстанс не выбран", "No instance selected");
        MediaChatStatus = T(mediaChatStatusText.Value.ru, mediaChatStatusText.Value.en);
        _ = ObserveGameAsync();
        if (!IsAuthenticated || current == null || folder == null || exiting)
        {
            SetLoaderCompatibility(null);
            return;
        }
        _ = RefreshBuildStatusAsync(folder, storage, ct);
        _ = RefreshMediaChatStatusAsync(folder, storage, ct);
        _ = RefreshLoaderCompatibilityAsync(SelectedProfile, recommendedNeoForgeVersion, ct);
        _ = ConfigureBrokerAsync(folder, current.Token, ct);
        if (changedFolder)
        {
            RequestPackCheck();
            RequestMediaChatCheck();
        }
    }

    private void SetLoaderCompatibility(LoaderCompatibilityResult result)
    {
        loaderCompatibility = result;
        Changed(nameof(ShowLoaderNotice));
        Changed(nameof(IsLoaderMismatch));
        Changed(nameof(LoaderNoticeTitle));
        Changed(nameof(LoaderNoticeMessage));
        Changed(nameof(LoaderNoticeSeverity));
    }

    private void UpdateRecommendedNeoForge(Pack manifest)
    {
        var resolved = PackArchive.ResolveNeoForgeVersion(manifest);
        if (string.Equals(recommendedNeoForgeVersion, resolved, StringComparison.OrdinalIgnoreCase)) return;
        recommendedNeoForgeVersion = resolved;
        var profile = SelectedProfile;
        var ct = selectionLifetime?.Token ?? originLifetime.Token;
        if (IsAuthenticated && profile != null && !exiting)
            window.DispatcherQueue.TryEnqueue(() =>
            {
                if (!exiting && EqualPath(SelectedProfile?.Folder, profile.Folder))
                    _ = RefreshLoaderCompatibilityAsync(profile, resolved, ct);
            });
    }

    private async Task RefreshLoaderCompatibilityAsync(Profile profile, string recommended, CancellationToken ct)
    {
        try
        {
            var result = await Task.Run(() => LoaderCompatibility.Check(profile, recommended), ct);
            ct.ThrowIfCancellationRequested();
            if (EqualPath(SelectedProfile?.Folder, profile.Folder))
                SetLoaderCompatibility(result);
        }
        catch (Exception)
        {
            if (!ct.IsCancellationRequested && EqualPath(SelectedProfile?.Folder, profile.Folder))
                SetLoaderCompatibility(null);
        }
    }

    private async Task RefreshBuildStatusAsync(string folder, Storage currentStorage, CancellationToken ct)
    {
        try
        {
            var (installed, tracked) = await Task.Run(() =>
            {
                var managed = currentStorage.Managed(folder);
                return (Installer.HasInstalledPack(folder, managed, currentStorage.MediaChatManaged(folder)), managed.Count != 0);
            }, ct);
            ct.ThrowIfCancellationRequested();
            managedPack = tracked;
            SetPackAction(installed, packUpdateAvailable);
            Changed(nameof(PackActionLabel));
            Changed(nameof(PrimaryAction));
            buildStatusText = installed
                ? ("Сборка установлена", "Modpack installed")
                : ("Сборка не установлена", "Modpack not installed");
            BuildStatus = T(buildStatusText.Value.ru, buildStatusText.Value.en);
        }
        catch (Exception)
        {
            if (!ct.IsCancellationRequested)
            {
                buildStatusText = ("Состояние сборки недоступно", "Modpack status unavailable");
                BuildStatus = T(buildStatusText.Value.ru, buildStatusText.Value.en);
            }
        }
    }

    private async Task RefreshMediaChatStatusAsync(string folder, Storage currentStorage, CancellationToken ct)
    {
        try
        {
            var (text, installed) = await Task.Run(() =>
            {
                var state = Installer.DescribeMediaChatState(folder,
                    currentStorage.MediaChatManaged(folder), currentStorage.Managed(folder), out var isInstalled);
                return (state, isInstalled);
            }, ct);
            ct.ThrowIfCancellationRequested();
            if (!EqualPath(SelectedProfile?.Folder, folder)) return;
            SetMediaChatAction(installed, mediaChatUpdateAvailable);
            mediaChatStatusText = null;
            MediaChatStatus = text;
        }
        catch (Exception)
        {
            if (!ct.IsCancellationRequested && EqualPath(SelectedProfile?.Folder, folder))
            {
                mediaChatStatusText = ("Состояние мода недоступно", "Mod status unavailable");
                MediaChatStatus = T(mediaChatStatusText.Value.ru, mediaChatStatusText.Value.en);
            }
        }
    }

    private void RefreshPackEvents()
    {
        if (!IsAuthenticated || session == null)
        {
            StopPackEvents();
            return;
        }
        if (packEventsLifetime != null) return;
        packEventsLifetime = CancellationTokenSource.CreateLinkedTokenSource(originLifetime.Token);
        var ct = packEventsLifetime.Token;
        _ = DesktopEvents.ListenForPacksAsync(api, session.Token, (available, name) => window.DispatcherQueue.TryEnqueue(() =>
        {
            if (ct.IsCancellationRequested) return;
            packPublished = available;
            PackName = available ? name ?? "" : "";
            if (available)
            {
                RequestPackCheck();
            }
            else
            {
                packCheckPending = false;
                SetPackAction(buildInstalled, false);
                ResetDeferral();
            }
            RequestMediaChatCheck();
        }), ct);
        _ = DesktopEvents.ListenForProfileAsync(api, session.Token, () => window.DispatcherQueue.TryEnqueue(() =>
        {
            if (!ct.IsCancellationRequested) _ = RefreshProfileAsync(force: true);
        }), connected => window.DispatcherQueue.TryEnqueue(() =>
        {
            if (ct.IsCancellationRequested) return;
            if (connected) profileTimer.Stop();
            else if (IsAuthenticated) profileTimer.Start();
        }), ct);
    }

    private void StopPackEvents()
    {
        packEventsLifetime?.Cancel();
        packEventsLifetime?.Dispose();
        packEventsLifetime = null;
        profileRefreshQueued = false;
        packPublished = false;
        packCheckPending = false;
        reportedPackInstalls.Clear();
        mediaChatCheckPending = false;
        SetPackAction(false, false);
        SetMediaChatAction(false, false);
        ResetMediaChatDeferral();
    }

    private void SetPackAction(bool installed, bool available)
    {
        if (buildInstalled == installed && packUpdateAvailable == available) return;
        var availabilityChanged = packUpdateAvailable != available;
        buildInstalled = installed;
        packUpdateAvailable = available;
        Changed(nameof(PackActionLabel));
        Changed(nameof(PrimaryAction));
        if (availabilityChanged) Changed(nameof(HasPackUpdate));
    }

    private void SetMediaChatAction(bool installed, bool available)
    {
        if (mediaChatInstalled == installed && mediaChatUpdateAvailable == available) return;
        var availabilityChanged = mediaChatUpdateAvailable != available;
        mediaChatInstalled = installed;
        mediaChatUpdateAvailable = available;
        Changed(nameof(MediaChatActionLabel));
        if (availabilityChanged) Changed(nameof(HasMediaChatUpdate));
    }

    private void SetAvailableAppVersion(string version)
    {
        if (availableAppVersion == version) return;
        availableAppVersion = version;
        Changed(nameof(HasAppUpdate));
        Changed(nameof(AppUpdateActionLabel));
        Changed(nameof(AppVersion));
    }

    private void RequestPackCheck()
    {
        if (!packPublished) return;
        packCheckPending = true;
        QueuePackCheck();
    }

    private void RequestMediaChatCheck()
    {
        mediaChatCheckPending = true;
        QueueMediaChatCheck();
    }

    private void QueuePackCheck()
    {
        if (packCheckQueued || !packCheckPending || !IsReady || !IsAuthenticated ||
            (SelectedProfile == null && session?.Folder == null)) return;
        packCheckQueued = window.DispatcherQueue.TryEnqueue(async () =>
        {
            packCheckQueued = false;
            if (!packCheckPending || !IsReady || !IsAuthenticated) return;
            packCheckPending = false;
            await RunAsync(null, CheckAnnouncedPackAsync, background: true);
        });
    }

    private void QueueMediaChatCheck()
    {
        if (mediaChatCheckQueued || !mediaChatCheckPending || !IsReady || !IsAuthenticated ||
            SelectedProfile == null) return;
        mediaChatCheckQueued = window.DispatcherQueue.TryEnqueue(async () =>
        {
            mediaChatCheckQueued = false;
            if (!mediaChatCheckPending || !IsReady || !IsAuthenticated || SelectedProfile == null) return;
            mediaChatCheckPending = false;
            await RunAsync(null, CheckAnnouncedMediaChatAsync, background: true, isMediaChat: true);
        });
    }

    private void SetGameRunning(bool running, bool selectedRunning)
    {
        if (running != gameRunning)
        {
            gameRunning = running;
            Changed(nameof(IsGameRunning));
            Changed(nameof(PrimaryAction));
        }
        if (selectedRunning != selectedGameRunning)
        {
            selectedGameRunning = selectedRunning;
            Changed(nameof(CanConfigureOptional));
        }
    }

    private async Task ObserveGameAsync()
    {
        if (observingGame || exiting || !IsAuthenticated) return;
        var selected = SelectedProfile?.Folder;
        var installed = session?.Folder;
        var launched = launchedGameFolder;
        var deferred = deferredPackFolder;
        var deferredMediaChat = deferredMediaChatFolder;
        var folders = new[] { selected, installed, launched, deferred, deferredMediaChat }.Where(folder => folder != null)
            .Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        if (folders.Length == 0) return;
        var account = accountGeneration;
        observingGame = true;
        try
        {
            var running = await Task.Run(() => folders.Where(GameProcess.IsRunning).ToArray());
            if (exiting || account != accountGeneration || !IsAuthenticated) return;
            if (EqualPath(selected, SelectedProfile?.Folder))
                SetGameRunning(running.Length > 0, running.Contains(selected, StringComparer.OrdinalIgnoreCase));
            if (deferred != null && EqualPath(deferred, deferredPackFolder) &&
                !running.Contains(deferred, StringComparer.OrdinalIgnoreCase))
            {
                ResetDeferral();
                RequestPackCheck();
            }
            if (deferredMediaChat != null && EqualPath(deferredMediaChat, deferredMediaChatFolder) &&
                !running.Contains(deferredMediaChat, StringComparer.OrdinalIgnoreCase))
            {
                ResetMediaChatDeferral();
                RequestMediaChatCheck();
            }
        }
        finally { observingGame = false; }
    }

    private async Task<string> ConfigureBrokerAsync(string folder, string token, CancellationToken ct, bool askForApproval = false)
    {
        var connection = api;
        var currentBroker = broker;
        try
        {
            var config = await connection.BrokerConfig(token, ct);
            ct.ThrowIfCancellationRequested();
            brokerConfig = config;
            if (string.IsNullOrWhiteSpace(config.api) || string.IsNullOrWhiteSpace(config.networkId) ||
                !EqualPath(Api.NormalizeOrigin(config.api), connection.Origin))
                return askForApproval ? T("Единый вход для этого сервера недоступен.", "Single sign-on is unavailable for this server.") : null;
            var alreadyConfigured = await Task.Run(() =>
            {
                var path = Path.Combine(folder, "config", Broker.ConfigName);
                return Paths.Exists(path) && new FileInfo(path).Length <= 65536 &&
                    EqualPath(Json.Decode<BrokerConfig>(File.ReadAllBytes(path)).api, connection.Origin) &&
                    currentBroker.IsConfigured(folder, config.networkId);
            }, ct);
            if (!alreadyConfigured)
            {
                if (!askForApproval) return null;
                var details = new StackPanel { Spacing = 8, Children =
                {
                    DialogText(T(
                        "Разрешить выбранному экземпляру Minecraft использовать единый вход MediaChat и адреса этой сети?",
                        "Allow the selected Minecraft instance to use MediaChat single sign-on and this network's addresses?")),
                    new LocationLink { Location = folder }
                } };
                if (!await ConfirmAsync(T("Доверенная сборка", "Trusted modpack"), details, ct))
                    return T("Настройка единого входа отменена.", "Single sign-on setup cancelled.");
            }
            ct.ThrowIfCancellationRequested();
            var currentDevice = deviceId;
            await Task.Run(() => currentBroker.Configure(folder, connection.Origin, config.networkId, config.trustedServers, currentDevice), ct);
            return askForApproval ? T("Единый вход подключен.", "Single sign-on connected.") : null;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            if (askForApproval) throw;
            return null;
        }
        catch (Exception ex)
        {
            return askForApproval ? T("Не удалось настроить единый вход. ", "Could not configure single sign-on. ") + ex.Message : null;
        }
    }

    private static string Roaming => Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);

    internal Task DiscoverLaunchersAsync() => RunAsync(T("Ищем установленные лаунчеры...", "Searching for installed launchers..."), async ct =>
    {
        await RefreshLaunchersAsync(ct);
        if (IsAuthenticated) await LoadInstancesAsync(preferences.InstanceFolder ?? session.Folder, ct);
        return Launchers.Count == 0
            ? T("Лаунчеры не найдены. Можно указать EXE вручную.", "No launchers found. You can select an EXE manually.")
            : T($"Найдено лаунчеров: {Launchers.Count}.", $"Launchers found: {Launchers.Count}.");
    });

    private async Task RefreshLaunchersAsync(CancellationToken ct)
    {
        var options = await MediaChat.Profiles.FindLaunchersAsync(Roaming, preferences.LauncherExe, ct);
        ct.ThrowIfCancellationRequested();
        ReplaceLaunchers(options, preferences.LauncherExe);
    }

    private void ReplaceLaunchers(IReadOnlyList<LauncherOption> options, string preferred)
    {
        replacingLaunchers = true;
        try
        {
            Launchers.Clear();
            foreach (var option in options) Launchers.Add(option);
            SelectedLauncher = options.FirstOrDefault(option => EqualPath(option.ExecutablePath, preferred)) ??
                (options.Count == 1 && string.IsNullOrEmpty(preferred) ? options[0] : null);
        }
        finally { replacingLaunchers = false; }
        RefreshState();
    }

    internal Task SelectLauncherAsync(LauncherOption option) => replacingLaunchers || option == null ||
        ReferenceEquals(option, SelectedLauncher) || !Launchers.Contains(option) ? Task.CompletedTask :
        RunAsync(T("Загружаем инстансы лаунчера...", "Loading launcher instances..."), async ct =>
        {
            await SaveLauncherAsync(option.ExecutablePath, ct, option);
            if (option.SupportsImport) _ = RefreshInstalledJavaAsync();
            return T($"Выбран {option.Name}.", $"Selected {option.Name}.");
        });

    internal Task DiscoverAsync() => !IsAuthenticated || SelectedLauncher == null ? Task.CompletedTask :
        RunAsync(T("Ищем инстансы выбранного лаунчера...", "Searching instances for the selected launcher..."), async ct =>
        {
            await LoadInstancesAsync(SelectedPath, ct);
            return Profiles.Count == 0
                ? T("В выбранном лаунчере нет инстансов.", "No instances found in the selected launcher.")
                : T($"Найдено инстансов: {Profiles.Count}.", $"Instances found: {Profiles.Count}.");
        });

    private async Task LoadInstancesAsync(string preferred, CancellationToken ct)
    {
        var profiles = await MediaChat.Profiles.FindForLauncherAsync(Roaming, SelectedLauncher, ct);
        ct.ThrowIfCancellationRequested();
        if (Directory.Exists(preferred) && !profiles.Any(profile => EqualPath(profile.Folder, preferred)))
        {
            try { profiles.Add(new Profile(T("Сохраненная сборка", "Saved modpack"), preferred, SelectedLauncher?.ExecutablePath)); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException) { }
        }
        ReplaceProfiles(profiles, preferred);
    }

    private void ReplaceProfiles(IEnumerable<Profile> profiles, string preferred)
    {
        replacingProfiles = true;
        try
        {
            Profiles.Clear();
            var folders = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var profile in profiles)
                if (folders.Add(profile.Folder)) Profiles.Add(profile);
        }
        finally { replacingProfiles = false; }
        SelectProfile(Profiles.FirstOrDefault(profile => EqualPath(profile.Folder, preferred)));
    }

    internal Task SelectInstanceAsync(Profile profile) => replacingProfiles || !IsAuthenticated || profile == null ||
        ReferenceEquals(profile, SelectedProfile) || !Profiles.Contains(profile) ? Task.CompletedTask :
        RunAsync(T("Сохраняем инстанс...", "Saving instance..."), async ct =>
        {
            await RememberInstanceAsync(profile, ct);
            return T("Инстанс выбран.", "Instance selected.");
        });

    internal Task ClearInstanceAsync() => !CanInstall ? Task.CompletedTask :
        RunAsync(T("Сбрасываем выбор инстанса...", "Clearing selected instance..."), async ct =>
        {
            var next = preferences.Copy();
            next.InstanceFolder = "";
            await SavePreferencesAsync(next, ct);
            SelectProfile(null);
            return T("Выбор инстанса сброшен.", "Instance selection cleared.");
        });

    internal Task ConfigureSelectedBrokerAsync() => !CanInstall ? Task.CompletedTask :
        RunAsync(T("Проверяем настройки единого входа...", "Checking single sign-on settings..."), ct =>
            ConfigureBrokerAsync(SelectedPath, session.Token, ct, askForApproval: true));

    private async Task RememberInstanceAsync(Profile profile, CancellationToken ct)
    {
        var next = preferences.Copy();
        next.LauncherExe = SelectedLauncher?.ExecutablePath ?? preferences.LauncherExe;
        next.InstanceFolder = profile.Folder;
        await SavePreferencesAsync(next, ct);
        var existing = Profiles.FirstOrDefault(candidate => EqualPath(candidate.Folder, profile.Folder));
        if (existing == null) Profiles.Add(profile);
        SelectProfile(existing ?? profile);
    }

    private Profile ResolveProfileForFolder(string path)
    {
        var normalized = Paths.Local(path);
        if (EqualPath(Path.GetFileName(normalized), "mods"))
            throw new IOException(T("Выберите родительскую папку каталога mods.", "Select the parent folder of the mods directory."));
        return Profiles.FirstOrDefault(candidate => EqualPath(candidate.Folder, normalized))
            ?? new Profile(T("Выбрано вручную", "Selected manually"), normalized, SelectedLauncher?.ExecutablePath);
    }

    internal Task BrowseAsync() => !CanBrowseProfile ? Task.CompletedTask : RunAsync(T("Выберите папку игры.", "Choose the game folder."), async ct =>
    {
        var picker = new FolderPicker(window.InteractionWindowId) { CommitButtonText = T("Выбрать папку сборки", "Choose modpack folder") };
        var result = await picker.PickSingleFolderAsync().AsTask(ct);
        ct.ThrowIfCancellationRequested();
        if (result == null) return T("Выбор отменен.", "Selection cancelled.");
        var profile = ResolveProfileForFolder(result.Path);
        await RememberInstanceAsync(profile, ct);
        return profile.InstanceId != null
            ? T("Найден и выбран инстанс лаунчера.", "Launcher instance found and selected.")
            : T("Папка сборки выбрана.", "Modpack folder selected.");
    });

    internal Task PlayAsync() => !CanPlay ? Task.CompletedTask : RunAsync(T("Проверяем запуск...", "Preparing launch..."), async ct =>
    {
        ct.ThrowIfCancellationRequested();
        var profile = SelectedProfile;
        var launcher = SelectedLauncher;
        if (profile != null)
        {
            var compat = await Task.Run(() => LoaderCompatibility.Check(profile, recommendedNeoForgeVersion), ct);
            if (EqualPath(SelectedProfile?.Folder, profile.Folder))
                SetLoaderCompatibility(compat);
            if (compat.IsMismatch)
            {
                var details = new StackPanel { Spacing = 8 };
                details.Children.Add(new InfoBar
                {
                    IsOpen = true,
                    IsClosable = false,
                    Severity = InfoBarSeverity.Warning,
                    Title = compat.Title,
                    Message = compat.Message
                });
                details.Children.Add(new LocationLink { Location = profile.Folder });
                details.Children.Add(DialogText(T(
                    "Можно продолжить запуск с текущей версией загрузчика или отменить и выбрать другой инстанс.",
                    "You can continue launching with the current loader version, or cancel and pick another instance.")));
                if (!await ConfirmAsync(T("Несовместимая версия загрузчика", "Incompatible loader version"), details, ct, T("Все равно играть", "Play anyway")))
                    return T("Запуск отменен.", "Launch cancelled.");
            }
        }
        ct.ThrowIfCancellationRequested();
        Status = T("Открываем лаунчер...", "Opening launcher...");
        if (!StartProcess(MediaChat.Profiles.StartInfo(profile, launcher.ExecutablePath)))
            return T("Не удалось запустить лаунчер.", "Could not launch the launcher.");
        launchedGameFolder = profile?.Folder;
        return T("Лаунчер запущен.", "Launcher started.");
    });

    internal Task ChooseLauncherAsync() => RunAsync(T("Выберите EXE лаунчера Minecraft.", "Choose the Minecraft launcher EXE."), async ct =>
    {
        var picker = new FileOpenPicker(window.InteractionWindowId) { CommitButtonText = T("Выбрать лаунчер", "Choose launcher") };
        picker.FileTypeFilter.Add(".exe");
        if (preferences.LauncherExe != null) picker.SuggestedFolder = Path.GetDirectoryName(preferences.LauncherExe);
        var result = await picker.PickSingleFileAsync().AsTask(ct);
        if (result == null) return T("Выбор отменен.", "Selection cancelled.");
        var launcher = MediaChat.Profiles.ValidateLauncher(result.Path);
        await SaveLauncherAsync(launcher, ct);
        return T("Лаунчер сохранен.", "Launcher saved.");
    });

    internal Task ClearLauncherAsync() => !CanClearLauncher ? Task.CompletedTask :
        RunAsync(T("Сбрасываем настройки лаунчера...", "Clearing launcher settings..."), async ct =>
        {
            await SaveLauncherAsync(null, ct);
            return T("Путь к лаунчеру сброшен.", "Launcher path cleared.");
        });

    private async Task SaveLauncherAsync(string launcher, CancellationToken ct, LauncherOption known = null)
    {
        var instance = EqualPath(launcher, SelectedLauncher?.ExecutablePath) ? SelectedPath : "";
        var next = preferences.Copy();
        next.LauncherExe = launcher;
        next.InstanceFolder = instance;
        await SavePreferencesAsync(next, ct);
        if (known == null) await RefreshLaunchersAsync(ct);
        else SelectedLauncher = known;
        if (IsAuthenticated) await LoadInstancesAsync(instance, ct);
    }

    private async Task RefreshInstalledJavaAsync(CancellationToken cancellationToken = default)
    {
        javaScan?.Cancel();
        javaScan?.Dispose();
        javaScan = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token, cancellationToken);
        var ct = javaScan.Token;
        installedJavaStatusText = ("Ищем установленную Java...", "Searching for installed Java...");
        InstalledJavaStatus = T(installedJavaStatusText.Value.ru, installedJavaStatusText.Value.en);
        try
        {
            var installed = await InstalledJavaDiscovery.FindAsync(storageRoot, ct,
                IsPrismLauncher ? SelectedLauncher.Root : null);
            ct.ThrowIfCancellationRequested();
            InstalledJavaRuntimes.Clear();
            foreach (var runtime in installed) InstalledJavaRuntimes.Add(runtime);
            installedJavaStatusText = installed.Count == 0
                ? ("Установленная Java не найдена", "No installed Java found")
                : null;
            InstalledJavaStatus = installedJavaStatusText is { } text ? T(text.ru, text.en) : "";
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException)
        {
            if (!ct.IsCancellationRequested)
            {
                installedJavaStatusText = ("Не удалось проверить установленную Java", "Could not check installed Java");
                InstalledJavaStatus = T(installedJavaStatusText.Value.ru, installedJavaStatusText.Value.en);
            }
        }
    }

    internal Task EnsureJavaCatalogAsync() => Task.WhenAll(LoadJavaReleasesAsync(), RefreshInstalledJavaAsync());

    private async Task LoadJavaReleasesAsync()
    {
        if (loadingJavaCatalog || JavaReleases.Count > 0) return;
        loadingJavaCatalog = true;
        javaCatalogStatusText = ("Загружаем каталог Jabba...", "Loading Jabba catalog...");
        JavaCatalogStatus = T(javaCatalogStatusText.Value.ru, javaCatalogStatusText.Value.en);
        var ct = lifetime.Token;
        try
        {
            var releases = await JabbaJava.LoadCatalogAsync(ct);
            ct.ThrowIfCancellationRequested();
            foreach (var release in releases) JavaReleases.Add(release);
            javaCatalogStatusText = releases.Count == 0
                ? ("В каталоге нет версий для Windows x64", "No Windows x64 versions found in catalog")
                : null;
            JavaCatalogStatus = javaCatalogStatusText is { } text ? T(text.ru, text.en) : "";
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (Exception ex) when (ex is HttpRequestException or IOException or JsonException or OperationCanceledException)
        {
            if (!exiting)
            {
                javaCatalogStatusText = (
                    "Не удалось загрузить каталог Jabba. Откройте раздел «Лаунчер» еще раз.",
                    "Could not load the Jabba catalog. Reopen the Launcher section to try again.");
                JavaCatalogStatus = T(javaCatalogStatusText.Value.ru, javaCatalogStatusText.Value.en);
            }
        }
        finally { loadingJavaCatalog = false; }
    }

    private void ReportProgress(OperationProgress progress, bool force = false)
    {
        if (progress == null || exiting || active == null) return;
        var now = Environment.TickCount64;
        var done = !progress.IsIndeterminate && (progress.Percent >= 100.0 ||
            (progress.TotalBytes > 0 && progress.CompletedBytes >= progress.TotalBytes));
        var modeChanged = progress.IsIndeterminate != Volatile.Read(ref lastProgressIndeterminate);
        var itemsChanged = progress.CompletedItems != Volatile.Read(ref lastProgressItems);
        if (!force && !done && !modeChanged && !itemsChanged && now - Interlocked.Read(ref lastProgressTickMs) < 60)
            return;
        Interlocked.Exchange(ref lastProgressTickMs, now);
        Volatile.Write(ref lastProgressItems, progress.CompletedItems);
        Volatile.Write(ref lastProgressIndeterminate, progress.IsIndeterminate);
        window.DispatcherQueue.TryEnqueue(() =>
        {
            if (exiting || active == null) return;
            var wasVisible = progressVisible;
            progressVisible = true;
            Set(ref progressIndeterminate, progress.IsIndeterminate, nameof(IsProgressIndeterminate));
            Set(ref progressPercent, progress.Percent, nameof(ProgressPercent));
            Set(ref progressDetail, progress.Detail, nameof(ProgressDetail));
            if (!wasVisible) Changed(nameof(HasProgress));
        });
    }

    private void ResetProgress()
    {
        Interlocked.Exchange(ref lastProgressTickMs, 0);
        Volatile.Write(ref lastProgressItems, -1);
        Volatile.Write(ref lastProgressIndeterminate, true);
        void Apply()
        {
            var wasVisible = progressVisible;
            progressVisible = false;
            Set(ref progressIndeterminate, true, nameof(IsProgressIndeterminate));
            Set(ref progressPercent, 0, nameof(ProgressPercent));
            Set(ref progressDetail, "", nameof(ProgressDetail));
            if (wasVisible) Changed(nameof(HasProgress));
        }
        if (window.DispatcherQueue.HasThreadAccess) Apply();
        else window.DispatcherQueue.TryEnqueue(Apply);
    }

    private void UpdateStatus(string text) => window.DispatcherQueue.TryEnqueue(() =>
    {
        if (!exiting && active != null) Status = text;
    });

    internal Task InstallJavaAsync() => !CanInstallJava ? Task.CompletedTask :
        RunAsync(T("Устанавливаем выбранную Java через Jabba...", "Installing selected Java via Jabba..."), async ct =>
        {
            ReportProgress(OperationProgress.Indeterminate(), force: true);
            var release = SelectedJavaRelease;
            var executable = await JabbaJava.InstallAsync(release, ct, storageRoot, UpdateStatus);
            if (release.Major == 21)
            {
                var next = preferences.Copy();
                next.Java21Path = executable;
                await SavePreferencesAsync(next, ct);
            }
            var label = JabbaJava.DescribeInstalled(executable) ?? release.ToString();
            JavaStatus = T($"Установлена {label}", $"Installed {label}");
            await RefreshInstalledJavaAsync(ct);
            return T($"{release.Vendor} {release.Version} готова к использованию.", $"{release.Vendor} {release.Version} is ready to use.");
        });

    internal Task ImportPrismAsync() => !CanImportPrism ? Task.CompletedTask :
        RunAsync(T("Получаем описание сборки...", "Fetching modpack details..."), async ct =>
        {
            var launcher = SelectedLauncher;
            var manifest = await FetchManifestAsync(session.Token, ct);

            string[] selectedOptional = null;
            if (manifest.optionalGroups?.Length > 0)
            {
                await dialogs.WaitAsync(ct);
                try
                {
                    var connection = api;
                    var accountToken = session.Token;
                    Status = T("Выберите необязательные моды.", "Select optional mods.");
                    var picked = await OptionalModsDialog.ShowAsync(Root, manifest.optionalGroups,
                        Array.Empty<string>(), ct, (mod, token) => connection.ModIcon(mod, accountToken, token));
                    if (picked == null) return T($"Импорт в {launcher.Name} отменен.", $"Import into {launcher.Name} cancelled.");
                    selectedOptional = picked;
                }
                finally { dialogs.Release(); }
            }

            var pack = OptionalMods.Select(manifest, selectedOptional ?? Array.Empty<string>());
            var id = Guid.NewGuid().ToString("N");
            var folder = Path.Combine(storageRoot, "prism-import", id);
            var zip = Path.Combine(folder, $"MediaChat-{PackArchive.SanitizeFileSegment(pack.version)}.zip");
            ExportedArchive exported;
            var opened = false;
            var imported = false;
            try
            {
                try
                {
                    Status = T($"Готовим полный архив сборки для {launcher.Name}...", $"Preparing full modpack archive for {launcher.Name}...");
                    ReportProgress(OperationProgress.Indeterminate(), force: true);
                    var javaPath = JabbaJava.FindJava21(storageRoot, preferences.Java21Path);
                    exported = await Task.Run(() => PackArchive.BuildAsync(LauncherArchiveFormat.MultiMcZip, zip, pack,
                        api, session.Token, javaPath, ct, progress => ReportProgress(progress), selectedOptional), ct);
                    await Task.Run(() => storage.RememberExportReceipt(exported.ToReceipt()), ct);
                }
                catch (OperationCanceledException)
                {
                    throw;
                }
                catch (ApiError ex) when (ex.Status == HttpStatusCode.Unauthorized)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    ResetProgress();
                    return await OfferDirectFolderInstallAsync(
                        T($"Не удалось подготовить архив для {launcher.Name}: {ex.Message}", $"Could not prepare archive for {launcher.Name}: {ex.Message}"),
                        pack, selectedOptional, ct, manifest);
                }

                ct.ThrowIfCancellationRequested();
                using var process = Process.Start(MediaChat.Profiles.ImportPrism(launcher, exported.Path));
                opened = process != null;
                if (!opened)
                {
                    ResetProgress();
                    return await OfferDirectFolderInstallAsync(
                        T($"Не удалось открыть импорт в {launcher.Name}.", $"Could not open import in {launcher.Name}."),
                        pack, selectedOptional, ct, manifest);
                }

                Status = T($"Подтвердите импорт в {launcher.Name}.", $"Confirm import in {launcher.Name}.");
                ReportProgress(OperationProgress.Indeterminate(), force: true);
                var wait = Stopwatch.StartNew();
                while (wait.Elapsed < TimeSpan.FromMinutes(2))
                {
                    if (process.HasExited && process.ExitCode != 0)
                    {
                        opened = false;
                        ResetProgress();
                        return await OfferDirectFolderInstallAsync(
                            T($"{launcher.Name} завершил запуск импорта с кодом {process.ExitCode}.", $"{launcher.Name} exited import launch with code {process.ExitCode}."),
                            pack, selectedOptional, ct, manifest);
                    }
                    var profiles = await MediaChat.Profiles.FindForLauncherAsync(Roaming, launcher, ct);
                    var created = profiles.FirstOrDefault(profile =>
                    {
                        var markerPath = Path.Combine(profile.Folder, exported.MarkerFileName);
                        try { return Paths.Exists(markerPath) && File.Exists(markerPath); }
                        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return false; }
                    });
                    if (created != null)
                    {
                        ct.ThrowIfCancellationRequested();
                        await RememberInstanceAsync(created, ct);
                        ReplaceProfiles(profiles, created.Folder);
                        imported = true;
                        ResetProgress();
                        var receipt = exported.ToReceipt();
                        var preview = await Task.Run(() => Installer.PreviewExportAdoption(created.Folder, receipt), ct);
                        if (preview.Missing == 0 && preview.PreservedModified == 0)
                            await TryReportPackInstallAsync(pack.releaseId, ct);
                        var details = new StackPanel { Spacing = 6 };
                        details.Children.Add(DialogText(T(
                            $"Инстанс MediaChat (версия {receipt.PackVersion}) создан в {launcher.Name}.",
                            $"MediaChat instance (version {receipt.PackVersion}) created in {launcher.Name}.")));
                        details.Children.Add(DialogText(T(
                            $"Совпадающих файлов: {preview.Matched.Count}",
                            $"Matching files: {preview.Matched.Count}")));
                        if (preview.PreservedModified > 0)
                            details.Children.Add(DialogText(T(
                                $"Измененных или ручных (будут сохранены): {preview.PreservedModified}",
                                $"Modified or manual (will be kept): {preview.PreservedModified}")));
                        if (preview.Missing > 0)
                            details.Children.Add(DialogText(T(
                                $"Отсутствующих файлов: {preview.Missing}",
                                $"Missing files: {preview.Missing}")));
                        details.Children.Add(DialogText(T(
                            "Добавить совпадающие файлы под управление MediaChat для автоматических обновлений? Измененные и ручные моды останутся без изменений.",
                            "Let MediaChat manage the matching files for automatic updates? Modified and manual mods will remain unchanged.")));
                        if (await ConfirmAsync(T("Инстанс создан", "Instance created"), details, ct, T("Управлять файлами", "Manage files")))
                        {
                            var adopted = await Task.Run(() => Installer.AdoptExportReceipt(storage, created.Folder, receipt), ct);
                            await SaveSessionAsync(created.Folder, Automatic, CancellationToken.None);
                            ResetDeferral();
                            var network = await ConfigureBrokerAsync(created.Folder, session.Token, ct, askForApproval: true);
                            RefreshSelection();
                            return T(
                                $"Инстанс создан в {launcher.Name}. Под управлением MediaChat файлов: {adopted.Matched.Count}. {network}",
                                $"Instance created in {launcher.Name}. Files managed by MediaChat: {adopted.Matched.Count}. {network}");
                        }
                        return T(
                            $"Инстанс создан в {launcher.Name}. Файлы оставлены как ручные.",
                            $"Instance created in {launcher.Name}. Files left unmanaged.");
                    }
                    await Task.Delay(TimeSpan.FromSeconds(1), ct);
                }
                return T(
                    $"{launcher.Name} еще не подтвердил импорт. После завершения обновите список инстансов и нажмите «Установить» для привязки файлов.",
                    $"{launcher.Name} has not confirmed the import yet. Once finished, refresh instances and click Install to link the files.");
            }
            finally
            {
                if (!opened || imported)
                {
                    TryDeleteImportFile(zip);
                    try { if (Directory.Exists(folder)) Directory.Delete(folder); }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
                }
            }
        });

    internal Task ExportArchiveAsync() => !CanExportArchive ? Task.CompletedTask :
        RunAsync(T("Получаем список файлов сборки...", "Fetching modpack file list..."), async ct =>
        {
            var format = LauncherArchiveFormat;
            var launcherName = LauncherFormats.DisplayName(format) ?? SelectedLauncher?.Name ?? T("лаунчера", "launcher");
            var extension = LauncherFormats.Extension(format);
            Pack manifest;
            try
            {
                manifest = await FetchManifestAsync(session.Token, ct);
            }
            catch (ApiError ex) when (ex.Status == HttpStatusCode.Unauthorized)
            {
                throw;
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                return await OfferDirectFolderInstallAsync(
                    T($"Не удалось получить описание сборки для {launcherName}: {ex.Message}", $"Could not fetch modpack details for {launcherName}: {ex.Message}"),
                    null, null, ct);
            }

            string[] optionalSelection = null;
            if (manifest.optionalGroups?.Length > 0)
            {
                var initial = string.IsNullOrEmpty(SelectedPath)
                    ? Array.Empty<string>()
                    : await ReadOptionalAsync(manifest, SelectedPath, ct);
                await dialogs.WaitAsync(ct);
                try
                {
                    var connection = api;
                    var accountToken = session.Token;
                    Status = T("Выберите необязательные моды для архива.", "Select optional mods for the archive.");
                    var picked = await OptionalModsDialog.ShowAsync(Root, manifest.optionalGroups, initial, ct,
                        (mod, token) => connection.ModIcon(mod, accountToken, token));
                    if (picked == null) return T("Создание архива отменено.", "Archive creation cancelled.");
                    optionalSelection = picked;
                }
                finally { dialogs.Release(); }
            }

            var pack = OptionalMods.Select(manifest, optionalSelection ?? Array.Empty<string>());
            var safeVersion = PackArchive.SanitizeFileSegment(pack.version);
            var exportDir = Path.Combine(storageRoot, "exports",
                DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + "-" + Guid.NewGuid().ToString("N").Substring(0, 6));
            var archivePath = Path.Combine(exportDir, $"MediaChat-{safeVersion}{extension}");
            ExportedArchive exported;
            try
            {
                Status = T($"Собираем полный архив для {launcherName}...", $"Building full archive for {launcherName}...");
                ReportProgress(OperationProgress.Indeterminate(), force: true);
                var javaPath = format == LauncherArchiveFormat.MultiMcZip
                    ? JabbaJava.FindJava21(storageRoot, preferences.Java21Path)
                    : null;
                exported = await Task.Run(() => PackArchive.BuildAsync(format, archivePath, pack, api, session.Token,
                    javaPath, ct, progress => ReportProgress(progress), optionalSelection), ct);
                await Task.Run(() => storage.RememberExportReceipt(exported.ToReceipt()), ct);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (ApiError ex) when (ex.Status == HttpStatusCode.Unauthorized)
            {
                throw;
            }
            catch (Exception ex)
            {
                ResetProgress();
                return await OfferDirectFolderInstallAsync(
                    T($"Не удалось создать архив для {launcherName}: {ex.Message}", $"Could not create archive for {launcherName}: {ex.Message}"),
                    pack, optionalSelection, ct, manifest);
            }

            ResetProgress();
            var created = exported.Path;
            try { LocationLink.OpenExplorerFile(created); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or System.Runtime.InteropServices.COMException) { }

            var content = new StackPanel
            {
                Spacing = 8,
                Children =
                {
                    DialogText(LauncherFormats.ImportInstructions(format)),
                    DialogText(T("Файл архива", "Archive file")),
                    new LocationLink { Location = created }
                }
            };
            await ShowDialogAsync(NewDialog(T($"Архив для {launcherName}", $"Archive for {launcherName}"), new ScrollViewer
            {
                Content = content,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                MaxHeight = 360
            }, T("Готово", "Done"), T("Закрыть", "Close")), ct);
            return T($"Архив для {launcherName} создан: {Path.GetFileName(created)}.", $"Archive created for {launcherName}: {Path.GetFileName(created)}.");
        });

    private async Task<string> OfferDirectFolderInstallAsync(string reason, Pack readyPack,
        string[] optionalSelection, CancellationToken ct, Pack manifest = null)
    {
        var prompt = reason + T(
            "\n\nМожно выбрать папку игры и установить сборку напрямую. Обновления и отслеживание файлов сохранятся.",
            "\n\nYou can select the game folder and install the modpack directly. Updates and file tracking will be preserved.");
        if (!await ConfirmAsync(T("Установка сборки напрямую", "Direct modpack install"), prompt, ct, T("Выбрать папку", "Choose folder")))
            return reason;

        var picker = new FolderPicker(window.InteractionWindowId) { CommitButtonText = T("Выбрать папку сборки", "Choose modpack folder") };
        var result = await picker.PickSingleFolderAsync().AsTask(ct);
        ct.ThrowIfCancellationRequested();
        if (result == null) return T("Выбор папки отменен.", "Folder selection cancelled.");
        var profile = ResolveProfileForFolder(result.Path);
        await RememberInstanceAsync(profile, ct);

        if (readyPack == null)
        {
            manifest = await FetchManifestAsync(session.Token, ct);
            readyPack = OptionalMods.Select(manifest, await ReadOptionalAsync(manifest, profile.Folder, ct));
        }
        return await InstallManifestAsync(profile.Folder, readyPack, background: false, liveOnly: false, ct,
            optionalSelection: optionalSelection, rawManifest: manifest);
    }

    private static void TryDeleteImportFile(string path)
    {
        try { File.Delete(Paths.LocalFile(path)); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }

    internal Task SetAutomaticAppUpdatesAsync(bool enabled) => !CanToggleAutomaticApp || enabled == AutomaticAppUpdates
        ? Task.CompletedTask : RunAsync(T("Настраиваем обновление приложения...", "Updating app update settings..."), async ct =>
        {
            if (enabled && !await ConfirmAsync(T("Автообновление MediaChat", "MediaChat auto-updates"),
                T(
                    "MediaChat будет проверять обновления при запуске и каждые 30 минут. Подписанные обновления будут устанавливаться автоматически с перезапуском приложения. Включить?",
                    "MediaChat will check for updates at startup and every 30 minutes. Signed updates will install automatically and restart the app. Enable?"), ct))
                return T("Настройки сохранены без изменений.", "Settings left unchanged.");
            var next = preferences.Copy();
            next.AutomaticAppUpdates = enabled;
            await SavePreferencesAsync(next, ct);
            return enabled ? T("Автообновление приложения включено.", "App auto-updates enabled.") : T("Автообновление приложения отключено.", "App auto-updates disabled.");
        });

    internal async Task SetBackgroundServiceAsync(bool enabled)
    {
        if (!CanConfigureBackgroundService || enabled == BackgroundServiceEnabled) return;
        configuringBackgroundService = true;
        Changed(nameof(CanConfigureBackgroundService));
        Status = T("Настраиваем фоновую службу Windows...", "Configuring Windows background service...");
        try
        {
            var applied = await WindowsBackgroundService.ConfigureAsync(enabled);
            Status = !applied ? T("Настройка фоновой службы отменена.", "Background service setup cancelled.") : enabled
                ? T("Фоновая служба Windows включена.", "Windows background service enabled.")
                : T("Фоновая служба Windows отключена.", "Windows background service disabled.");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or Win32Exception or InvalidOperationException)
        { Status = ex.Message; }
        finally
        {
            Set(ref backgroundServiceEnabled, WindowsBackgroundService.IsEnabled, nameof(BackgroundServiceEnabled));
            DesktopInstallation.SetStartup(BackgroundServiceEnabled);
            configuringBackgroundService = false;
            Changed(nameof(CanConfigureBackgroundService));
        }
    }

    private async Task SavePreferencesAsync(DesktopPreferences next, CancellationToken ct)
    {
        await Task.Run(() => storage.RememberPreferences(next), ct);
        preferences = next;
    }

    internal Task SetAutomaticAsync(bool enabled) => !CanToggleAutomatic || enabled == Automatic ? Task.CompletedTask :
        RunAsync(T("Настраиваем обновление сборки...", "Updating modpack update settings..."), async ct =>
        {
            var next = preferences.Copy();
            next.AutomaticPackUpdates = enabled;
            await SavePreferencesAsync(next, ct);
            if (!enabled) ResetDeferral();
            else RequestPackCheck();
            tray?.SetStatus(enabled || AutomaticMediaChat ? T("автообновление включено", "auto-update enabled") : null);
            return enabled ? T("Обновления включены.", "Updates enabled.") : T("Обновления отключены.", "Updates disabled.");
        });

    internal Task SetAutomaticMediaChatAsync(bool enabled) => !CanToggleAutomaticMediaChat || enabled == AutomaticMediaChat
        ? Task.CompletedTask : RunAsync(T("Настраиваем обновление мода MediaChat...", "Updating MediaChat mod update settings..."), async ct =>
        {
            var next = preferences.Copy();
            next.AutomaticMediaChatUpdates = enabled;
            await SavePreferencesAsync(next, ct);
            if (!enabled) ResetMediaChatDeferral();
            else RequestMediaChatCheck();
            tray?.SetStatus(Automatic || enabled ? T("автообновление включено", "auto-update enabled") : null);
            return enabled
                ? T("Автообновление мода MediaChat включено.", "MediaChat mod auto-updates enabled.")
                : T("Автообновление мода MediaChat отключено.", "MediaChat mod auto-updates disabled.");
        });

    internal Task SetAllowLivePacksAsync(bool enabled) => !IsReady || enabled == AllowLivePacks ? Task.CompletedTask :
        RunAsync(T("Сохраняем настройки сборки...", "Saving modpack settings..."), async ct =>
        {
            var next = preferences.Copy();
            next.AllowLivePacks = enabled;
            await SavePreferencesAsync(next, ct);
            if (enabled && Automatic) RequestPackCheck();
            return T("Настройки обновления сохранены.", "Update settings saved.");
        });

    private async Task SaveSessionAsync(string folder, bool automatic, CancellationToken ct)
    {
        var saved = new Session { Token = session.Token, Folder = folder, Automatic = automatic };
        await Task.Run(() => storage.Remember(saved), ct);
        session = saved;
    }

    private async Task<string> DisableAutomaticAsync()
    {
        if (!Automatic) return null;
        var disabled = preferences.Copy();
        disabled.AutomaticPackUpdates = false;
        preferences = disabled;
        ResetDeferral();
        try { await Task.Run(() => storage.RememberPreferences(disabled)); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or CryptographicException)
        { return T("Не удалось сохранить отключение автообновления. ", "Could not save disabling auto-updates. ") + ex.Message; }
        return null;
    }

    internal Task ConfigureOptionalAsync() => !CanConfigureOptional ? Task.CompletedTask :
        RunAsync(T("Получаем список дополнительных модов...", "Fetching optional mods list..."), async ct =>
        {
            var folder = SelectedPath;
            await CheckInstallFolderAsync(folder, ct);
            var manifest = await FetchManifestAsync(session.Token, ct);
            if (manifest.optionalGroups?.Length is null or 0) return T("В этой сборке пока нет дополнительных модов.", "This modpack has no optional mods yet.");
            var initial = await ReadOptionalAsync(manifest, folder, ct);
            await dialogs.WaitAsync(ct);
            string[] selected;
            try
            {
                var connection = api;
                var accountToken = session.Token;
                Status = T("Выберите необязательные моды.", "Select optional mods.");
                selected = await OptionalModsDialog.ShowAsync(Root, manifest.optionalGroups, initial, ct,
                    (mod, token) => connection.ModIcon(mod, accountToken, token));
            }
            finally { dialogs.Release(); }
            if (selected == null) return T("Выбор дополнительных модов отменен.", "Optional mod selection cancelled.");
            return await InstallManifestAsync(folder, OptionalMods.Select(manifest, selected), false, false, ct,
                optionalSelection: selected, rawManifest: manifest);
        });

    internal Task InstallAsync(bool repairMissing = false) => !CanInstall ? Task.CompletedTask :
        RunAsync(T("Получаем список модов...", "Fetching mod list..."), async ct =>
        {
            repairMissing |= retryPack && retryRepair;
            retryPack = false;
            retryRepair = false;
            PackFailure = "";
            Changed(nameof(PackFailure));
            try
            {
                var folder = SelectedPath;
                var manifest = await FetchManifestAsync(session.Token, ct);
                var pack = OptionalMods.Select(manifest, await ReadOptionalAsync(manifest, folder, ct));
                var liveOnly = AllowLivePacks && await Task.Run(() => GameProcess.IsRunning(folder), ct);
                return await InstallManifestAsync(folder, pack, false, liveOnly, ct, rawManifest: manifest, repairMissing: repairMissing);
            }
            catch (Exception ex) when (ex is IOException or HttpRequestException or OperationCanceledException)
            {
                retryPack = true;
                retryRepair = repairMissing;
                PackFailure = ct.IsCancellationRequested
                    ? T("Загрузка приостановлена. Готовые файлы сохранены.", "Download paused. Completed files were saved.")
                    : ex.Message;
                Changed(nameof(PackFailure));
                throw;
            }
        });

    private async Task<Pack> FetchManifestAsync(string token, CancellationToken ct)
    {
        var manifest = await api.Manifest(token, ct);
        ct.ThrowIfCancellationRequested();
        PackName = manifest.name ?? "";
        UpdateRecommendedNeoForge(manifest);
        return manifest;
    }

    internal string VoiceChatHost()
    {
        var address = brokerConfig?.trustedServers?.FirstOrDefault();
        return Uri.TryCreate("tcp://" + address, UriKind.Absolute, out var uri) ? uri.DnsSafeHost : "";
    }

    internal Task TestVoiceChatAsync(string host, int port) => RunAsync(T("Проверяем Simple Voice Chat…", "Testing Simple Voice Chat…"), async ct =>
    {
        try
        {
            var latency = await VoiceChatProbe.PingAsync(host, port, ct);
            return latency is long ms
                ? T($"Голосовой сервер ответил за {ms} мс", $"Voice server responded in {ms} ms")
                : T($"Нет ответа по UDP на порту {port}", $"No UDP response on port {port}");
        }
        catch (System.Net.Sockets.SocketException) { return T("Не удалось связаться с голосовым сервером", "Could not reach the voice server"); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return T("Не удалось разрешить адрес сервера", "Could not resolve server address"); }
    });

    internal Task SendMinecraftLogAsync() => !IsAuthenticated ? Task.CompletedTask :
        RunAsync(T("Проверяем запрос на журнал…", "Checking log request…"), async ct =>
    {
        var folder = SelectedPath;
        if (string.IsNullOrEmpty(folder)) return T("Выберите инстанс в разделе «Сборка»", "Select an instance in the Modpack section");
        var token = session.Token;
        var inbox = await api.DiagnosticInbox(token, ct);
        if (!Guid.TryParseExact(inbox.request?.id, "D", out var request)) return T("Запросов на журнал нет", "No log requests pending");
        var log = await Task.Run(() => MinecraftDiagnosticLog.ReadTail(folder), ct);
        if (string.IsNullOrWhiteSpace(log)) return T("В latest.log нет строк для отправки", "latest.log has no lines to send");
        var preview = new StackPanel { Spacing = 8, Children =
        {
            DialogText(T("Этот фрагмент latest.log получит владелец сервера.", "This excerpt of latest.log will be sent to the server owner.")),
            new TextBox { Text = log, IsReadOnly = true, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, Height = 220,
                Header = T("Последние строки журнала", "Latest log lines") },
        }};
        if (!await ConfirmAsync(T("Отправить журнал Minecraft?", "Send Minecraft log?"), preview, ct, T("Отправить", "Send")))
            return T("Журнал не отправлен", "Log not sent");
        ct.ThrowIfCancellationRequested();
        await api.SendDiagnosticLog(request, log, token, ct);
        return T("Журнал отправлен", "Log sent");
    });

    private Task<string[]> ReadOptionalAsync(Pack pack, string folder, CancellationToken ct) => Task.Run(() =>
        pack.optionalGroups?.Length > 0
            ? storage.LoadOptionalGroups(folder) ?? OptionalMods.InferLegacy(pack, storage, folder)
            : Array.Empty<string>(), ct);

    private async Task CheckInstallFolderAsync(string folder, CancellationToken ct)
    {
        try { await Task.Run(() => Paths.Local(folder), ct); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            if (EqualPath(folder, session.Folder))
            {
                var saveError = await DisableAutomaticAsync();
                if (saveError != null) throw new IOException(saveError, ex);
            }
            throw;
        }
        var blocked = await Task.Run(() => GameProcess.Check(folder), ct);
        if (blocked != null) throw new GameRunningException(blocked);
    }

    internal Task InstallMediaChatAsync() => !CanConfigureMediaChat ? Task.CompletedTask :
        RunAsync(T("Получаем описание мода MediaChat...", "Fetching MediaChat mod details..."), async ct =>
        {
            var folder = SelectedPath;
            await CheckInstallFolderAsync(folder, ct);
            Pack pack;
            try { pack = await api.MediaChatManifest(session.Token, ct); }
            catch (ApiError ex) when (ex.Status == HttpStatusCode.NotFound)
            { return T("Мод MediaChat недоступен на сервере.", "MediaChat mod is not available on the server."); }
            if (pack.mods.Length == 0) return T("Мод MediaChat недоступен на сервере.", "MediaChat mod is not available on the server.");
            UpdateRecommendedNeoForge(pack);
            var relative = Installer.RelativePath(pack.mods[0], true);
            var details = new StackPanel { Spacing = 6 };
            details.Children.Add(DialogText(T($"Версия {pack.version}", $"Version {pack.version}")));
            var profile = EqualPath(SelectedProfile?.Folder, folder)
                ? SelectedProfile
                : new Profile("", folder, SelectedLauncher?.ExecutablePath);
            var compat = await Task.Run(() => LoaderCompatibility.Check(profile, PackArchive.ResolveNeoForgeVersion(pack)), ct);
            if (EqualPath(SelectedProfile?.Folder, folder))
                SetLoaderCompatibility(compat);
            if (compat.NeedsWarning)
                details.Children.Add(new InfoBar
                {
                    IsOpen = true,
                    IsClosable = false,
                    Severity = compat.IsMismatch ? InfoBarSeverity.Warning : InfoBarSeverity.Informational,
                    Title = compat.Title,
                    Message = compat.Message
                });
            details.Children.Add(new LocationLink { Location = Path.Combine(folder, relative), Caption = relative });
            details.Children.Add(DialogText(T("Папка инстанса", "Instance folder")));
            details.Children.Add(new LocationLink { Location = folder });
            details.Children.Add(DialogText(T(
                "Закройте игру. Моды выполняют код при запуске Minecraft. Продолжайте, только если доверяете серверу. Будет изменен только файл mods/MediaChat.jar; остальные моды, конфиги и пользовательские файлы не затрагиваются.",
                "Close the game. Mods run code when Minecraft starts. Continue only if you trust the server. Only mods/MediaChat.jar will be modified; other mods, configs, and user files are untouched.")));
            var title = mediaChatInstalled
                ? T("Обновление мода MediaChat", "Update MediaChat mod")
                : T("Установка мода MediaChat", "Install MediaChat mod");
            var accept = mediaChatInstalled ? T("Обновить", "Update") : T("Установить", "Install");
            if (!await ConfirmAsync(title, details, ct, accept))
                return T("Установка отменена.", "Installation cancelled.");
            await CheckInstallFolderAsync(folder, ct);
            Status = T("Проверяем файл и устанавливаем мод MediaChat...", "Verifying file and installing MediaChat mod...");
            ReportProgress(OperationProgress.Indeterminate(), force: true);
            var result = await Task.Run(() => installer.InstallMediaChat(folder, pack, session.Token, ct,
                progress => ReportProgress(progress)), ct);
            ResetProgress();
            ResetMediaChatDeferral();
            if (EqualPath(SelectedProfile?.Folder, folder))
            {
                SetMediaChatAction(mediaChatInstalled, false);
                _ = RefreshMediaChatStatusAsync(folder, storage, selectionLifetime?.Token ?? originLifetime.Token);
            }
            return result;
        }, isMediaChat: true);

    private Task<bool> HasPendingPackChangesAsync(string folder, Pack pack, CancellationToken ct, bool liveOnly = false) =>
        Task.Run(() => Installer.HasPendingChanges(folder, pack, storage.Managed(folder), liveOnly,
            storage.MediaChatManaged(folder)), ct);

    private Task<Installer.ChangePreview> PreviewPackChangesAsync(string folder, Pack pack, bool liveOnly,
        bool repairMissing, CancellationToken ct) => Task.Run(() => Installer.ChangePreview.Preview(folder, pack,
            storage.Managed(folder), storage.MediaChatManaged(folder), liveOnly, repairMissing, ct), ct);

    private async Task<string> CheckAnnouncedMediaChatAsync(CancellationToken ct)
    {
        var target = SelectedProfile?.Folder;
        if (target == null) return null;
        Pack pack;
        try { pack = await api.MediaChatManifest(session.Token, ct); }
        catch (ApiError ex) when (ex.Status == HttpStatusCode.NotFound)
        {
            SetMediaChatAction(mediaChatInstalled, false);
            ResetMediaChatDeferral();
            return null;
        }
        if (pack.mods.Length == 0)
        {
            SetMediaChatAction(mediaChatInstalled, false);
            ResetMediaChatDeferral();
            return null;
        }
        try
        {
            var (mediaChatManaged, packManaged) = await Task.Run(() =>
                (storage.MediaChatManaged(target), storage.Managed(target)), ct);
            if (!Installer.IsMediaChatTracked(mediaChatManaged, packManaged))
            {
                if (EqualPath(SelectedProfile?.Folder, target))
                    SetMediaChatAction(mediaChatInstalled, false);
                ResetMediaChatDeferral();
                return null;
            }
            var pending = await Task.Run(() =>
                Installer.HasPendingMediaChatChanges(target, pack, mediaChatManaged, packManaged), ct);
            if (EqualPath(SelectedProfile?.Folder, target))
                SetMediaChatAction(mediaChatInstalled, pending);
            if (!pending || !AutomaticMediaChat)
            {
                ResetMediaChatDeferral();
                return null;
            }
            if (await Task.Run(() => GameProcess.IsRunning(target), ct))
            {
                deferredMediaChatFolder = target;
                return null;
            }
            var result = await Task.Run(() => installer.InstallMediaChat(target, pack, session.Token, ct,
                progress => ReportProgress(progress)), ct);
            ResetMediaChatDeferral();
            if (EqualPath(SelectedProfile?.Folder, target))
            {
                SetMediaChatAction(mediaChatInstalled, false);
                _ = RefreshMediaChatStatusAsync(target, storage, selectionLifetime?.Token ?? originLifetime.Token);
            }
            return result;
        }
        catch (GameRunningException)
        {
            if (AutomaticMediaChat) deferredMediaChatFolder = target;
            throw;
        }
        catch (IOException) when (GameProcess.IsRunning(target))
        {
            if (AutomaticMediaChat) deferredMediaChatFolder = target;
            throw new GameRunningException(T(
                "Обновление мода MediaChat продолжится после выхода из игры.",
                "MediaChat mod update will resume after you close the game."));
        }
    }

    private async Task<string> CheckAnnouncedPackAsync(CancellationToken ct)
    {
        var target = Automatic ? session.Folder : null;
        var selected = SelectedProfile?.Folder ?? session.Folder;
        if (target == null && selected == null) return null;
        Pack manifest;
        try { manifest = await FetchManifestAsync(session.Token, ct); }
        catch (ApiError ex) when (ex.Status == HttpStatusCode.NotFound)
        {
            SetPackAction(buildInstalled, false);
            ResetDeferral();
            return null;
        }

        if (selected != null && !EqualPath(selected, target))
        {
            try
            {
                var hasUpdate = await Task.Run(() =>
                {
                    var managed = storage.Managed(selected);
                    if (managed.Count == 0) return false;
                    var known = storage.LoadOptionalGroups(selected) ?? OptionalMods.InferLegacy(manifest, storage, selected);
                    var selectedPack = OptionalMods.Select(manifest, known);
                    return Installer.HasPendingChanges(selected, selectedPack, managed, false, storage.MediaChatManaged(selected));
                }, ct);
                if (EqualPath(SelectedProfile?.Folder, selected))
                    SetPackAction(buildInstalled, packPublished && hasUpdate);
                await TryReportVerifiedPackInstallAsync(selected, manifest, ct);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or CryptographicException or
                SerializationException or InvalidDataException)
            {
                SetPackAction(buildInstalled, false);
                if (target == null) throw;
            }
        }
        if (target == null || !packPublished) return null;

        try
        {
            var pack = OptionalMods.Select(manifest, await ReadOptionalAsync(manifest, target, ct));
            var pending = await HasPendingPackChangesAsync(target, pack, ct);
            if (EqualPath(SelectedProfile?.Folder, target)) SetPackAction(buildInstalled, packPublished && pending);
            if (!pending || !packPublished)
            {
                if (packPublished) await TryReportVerifiedPackInstallAsync(target, manifest, ct);
                ResetDeferral();
                return null;
            }
            var running = await Task.Run(() => GameProcess.IsRunning(target), ct);
            if (running)
            {
                deferredPackFolder = target;
                if (!AllowLivePacks || !await HasPendingPackChangesAsync(target, pack, ct, liveOnly: true))
                    return null;
                return packPublished ? await InstallManifestAsync(target, pack, true, true, ct) : null;
            }
            if (!packPublished) return null;
            var result = await InstallManifestAsync(target, pack, true, false, ct, rawManifest: manifest);
            ResetDeferral();
            return result;
        }
        catch (GameRunningException)
        {
            if (packPublished) deferredPackFolder = target;
            throw;
        }
        catch (IOException) when (GameProcess.IsRunning(target))
        {
            if (packPublished) deferredPackFolder = target;
            throw new GameRunningException(T(
                "Обновление сборки продолжится после выхода из игры.",
                "Modpack update will resume after you close the game."));
        }
    }

    private async Task TryReportPackInstallAsync(string releaseId, CancellationToken ct)
    {
        if (releaseId == null || reportedPackInstalls.Contains(releaseId)) return;
        try
        {
            await api.ReportPackInstallAsync(session.Token, releaseId, ct);
            reportedPackInstalls.Add(releaseId);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ApiError or
            HttpRequestException or OperationCanceledException) { }
    }

    private async Task TryReportVerifiedPackInstallAsync(string folder, Pack pack, CancellationToken ct)
    {
        if (pack.releaseId == null || reportedPackInstalls.Contains(pack.releaseId)) return;
        try
        {
            var installed = await Task.Run(() => Installer.MatchesInstalledPack(folder, pack, storage.Managed(folder),
                storage.MediaChatManaged(folder), ct), ct);
            if (installed) await TryReportPackInstallAsync(pack.releaseId, ct);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or OperationCanceledException or
            CryptographicException or SerializationException) { }
    }

    private async Task<string> InstallManifestAsync(string folder, Pack pack, bool background, bool liveOnly,
        CancellationToken ct, string[] optionalSelection = null, Pack rawManifest = null, bool repairMissing = false)
    {
        var knownFolder = EqualPath(session.Folder, folder);
        Installer.ChangePreview confirmed = null;
        if (!background && !liveOnly)
        {
            var receipt = await Task.Run(() =>
                storage.Managed(folder).Count == 0 ? storage.FindMatchingExportReceipt(folder) : null, ct);
            if (receipt != null)
            {
                var preview = await Task.Run(() => Installer.PreviewExportAdoption(folder, receipt), ct);
                var details = new StackPanel { Spacing = 6 };
                details.Children.Add(DialogText(T(
                    $"Папка содержит маркер архива MediaChat (версия {receipt.PackVersion}).",
                    $"Folder contains a MediaChat archive marker (version {receipt.PackVersion}).")));
                details.Children.Add(DialogText(T($"Совпадающих файлов: {preview.Matched.Count}", $"Matching files: {preview.Matched.Count}")));
                if (preview.PreservedModified > 0)
                    details.Children.Add(DialogText(T(
                        $"Измененных или ручных (будут сохранены): {preview.PreservedModified}",
                        $"Modified or manual (will be kept): {preview.PreservedModified}")));
                if (preview.Missing > 0)
                    details.Children.Add(DialogText(T($"Отсутствующих файлов: {preview.Missing}", $"Missing files: {preview.Missing}")));
                details.Children.Add(DialogText(T(
                    "Добавить совпадающие файлы под управление MediaChat, чтобы будущие обновления могли заменять их? Файлы с измененным содержимым и ручные моды останутся без изменений.",
                    "Let MediaChat manage matching files so future updates can replace them? Modified and manual mods will remain unchanged.")));
                if (await ConfirmAsync(T("Найден импортированный архив MediaChat", "Imported MediaChat archive found"), details, ct, T("Управлять файлами", "Manage files")))
                {
                    await Task.Run(() => Installer.AdoptExportReceipt(storage, folder, receipt), ct);
                    if (rawManifest != null && optionalSelection == null && receipt.OptionalGroupIds != null)
                        pack = OptionalMods.Select(rawManifest, receipt.OptionalGroupIds);
                }
            }
        }
        if (!background)
        {
            if (pack.mods.Length == 0 && (pack.files?.Length ?? 0) == 0)
                return T("В наборе нет файлов для установки.", "There are no files to install in this pack.");
            confirmed = await PreviewPackChangesAsync(folder, pack, liveOnly, repairMissing, ct);
            if (confirmed.IsEmpty && liveOnly)
            {
                confirmed = await PreviewPackChangesAsync(folder, pack, false, repairMissing, ct);
                if (!confirmed.IsEmpty)
                    return T("Закройте игру, чтобы обновить остальные файлы сборки.", "Close the game to update the remaining modpack files.");
            }
            if (confirmed.IsEmpty && optionalSelection == null && (knownFolder || repairMissing || liveOnly))
            {
                await TryReportVerifiedPackInstallAsync(folder, rawManifest ?? pack, ct);
                if (EqualPath(SelectedProfile?.Folder, folder))
                {
                    SetPackAction(buildInstalled, false);
                    await RefreshBuildStatusAsync(folder, storage, ct);
                }
                return T("Проверка завершена. Менять файлы сборки не требуется.", "Verification complete. No modpack files need changes.") +
                    (confirmed.Preserved > 0 ? T($" Сохранено пользовательских файлов: {confirmed.Preserved}.",
                        $" Preserved user files: {confirmed.Preserved}.") : "");
            }
        }
        if (confirmed is { IsEmpty: false })
        {
            if (!liveOnly && await Task.Run(() => GameProcess.IsRunning(folder), ct))
                return T("Закройте игру, чтобы обновить файлы сборки.", "Close the game to update modpack files.");
            var details = new StackPanel { Spacing = 6 };
            details.Children.Add(DialogText(T($"Версия {pack.version}. Скачать файлов: {confirmed.Downloads.Length}. Отключить: {confirmed.Disables.Length}.",
                $"Version {pack.version}. Files to download: {confirmed.Downloads.Length}. To disable: {confirmed.Disables.Length}.")));
            if (!liveOnly)
            {
                var profile = EqualPath(SelectedProfile?.Folder, folder)
                    ? SelectedProfile
                    : new Profile("", folder, SelectedLauncher?.ExecutablePath);
                var compat = await Task.Run(() => LoaderCompatibility.Check(profile, PackArchive.ResolveNeoForgeVersion(pack)), ct);
                if (EqualPath(SelectedProfile?.Folder, folder))
                    SetLoaderCompatibility(compat);
                if (compat.NeedsWarning)
                    details.Children.Add(new InfoBar
                    {
                        IsOpen = true,
                        IsClosable = false,
                        Severity = compat.IsMismatch ? InfoBarSeverity.Warning : InfoBarSeverity.Informational,
                        Title = compat.Title,
                        Message = compat.Message
                    });
            }
            var files = confirmed.Downloads.Concat(confirmed.Disables).ToArray();
            foreach (var file in files.Take(8))
                details.Children.Add(new LocationLink { Location = Path.Combine(folder, file), Caption = file });
            if (files.Length > 8) details.Children.Add(DialogText(T("И еще ", "And ") + (files.Length - 8) + T("", " more")));
            details.Children.Add(DialogText(T("Папка сборки", "Modpack folder")));
            details.Children.Add(new LocationLink { Location = folder });
            details.Children.Add(DialogText(liveOnly
                ? T("Будут обновлены ресурспаки и шейдерпаки.", "Resource packs and shader packs will be updated.")
                : T(
                    "Закройте игру. Моды выполняют код при запуске Minecraft. Продолжайте, только если доверяете серверу. Устаревшие файлы MediaChat будут отключены.",
                    "Close the game. Mods run code when Minecraft starts. Continue only if you trust the server. Outdated MediaChat files will be disabled.") +
                (Automatic && !knownFolder
                    ? T(" Следующие версии этой сборки будут устанавливаться автоматически.", " Future versions of this modpack will install automatically.")
                    : "")));
            if (repairMissing) details.Children.Add(DialogText(T("Отсутствующие файлы MediaChat будут скачаны заново.", "Missing MediaChat files will be downloaded again.")));
            var title = liveOnly ? T("Обновление ресурсов", "Update resources")
                : repairMissing ? T("Восстановление сборки", "Repair modpack")
                : T("Установка сборки", "Install modpack");
            var accept = liveOnly ? T("Обновить", "Update") : repairMissing ? T("Восстановить", "Repair") : T("Установить", "Install");
            if (!await ConfirmAsync(title, details, ct, accept))
                return T("Установка отменена.", "Installation cancelled.");
        }
        if (!liveOnly) await CheckInstallFolderAsync(folder, ct);
        Status = liveOnly ? T("Обновляем ресурспаки и шейдерпаки...", "Updating resource packs and shader packs...") :
            background ? T("Обновляем сборку...", "Updating modpack...") : T("Проверяем файлы и устанавливаем набор...", "Verifying files and installing modpack...");
        ReportProgress(OperationProgress.Indeterminate(), force: true);
        var result = await Task.Run(() => installer.Install(folder, pack, session.Token, ct, livePacksOnly: liveOnly,
            onProgress: progress => ReportProgress(progress), repairMissing: repairMissing, confirmed: confirmed), ct);
        ResetProgress();
        if (!liveOnly) await TryReportVerifiedPackInstallAsync(folder, rawManifest ?? pack, ct);
        if (!knownFolder && !liveOnly)
        {
            await SaveSessionAsync(folder, Automatic, CancellationToken.None);
            ResetDeferral();
        }
        if (optionalSelection != null)
        {
            try
            {
                await Task.Run(() => storage.RememberOptionalGroups(folder, optionalSelection));
                result += T(" Выбор дополнительных модов сохранен.", " Optional mod selection saved.");
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or CryptographicException or
                InvalidDataException or SerializationException)
            {
                result += T(" Не удалось сохранить выбор дополнительных модов. ", " Could not save optional mod selection. ") + ex.Message;
                if (SameFolder && Automatic)
                {
                    var saveError = await DisableAutomaticAsync();
                    result += " " + (saveError ?? T("Автообновление сборки отключено.", "Modpack auto-updates disabled."));
                    tray?.SetStatus(null);
                }
            }
        }
        if (EqualPath(SelectedProfile?.Folder, folder))
        {
            SetPackAction(buildInstalled, liveOnly && packPublished);
            if (!background && !liveOnly)
                result += " " + await ConfigureBrokerAsync(folder, session.Token, ct, askForApproval: true);
            RefreshSelection();
        }
        return result;
    }

    private static TextBlock DialogText(string text) => new() { Text = text, TextWrapping = TextWrapping.Wrap };

    private static ContentDialog NewDialog(string title, object content, string accept, string reject) => new()
    {
        Title = title, Content = content, PrimaryButtonText = accept, CloseButtonText = reject,
        DefaultButton = ContentDialogButton.Close
    };

    private Task<bool> ConfirmAsync(string title, object content, CancellationToken ct, string accept = null) =>
        ShowDialogAsync(NewDialog(title, new ScrollViewer
        {
            Content = content is string text ? DialogText(text) : content,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto, MaxHeight = 350
        }, accept ?? T("Разрешить", "Allow"), T("Отмена", "Cancel")), ct);

    private async Task<bool> ShowDialogAsync(ContentDialog dialog, CancellationToken ct)
    {
        await dialogs.WaitAsync(ct);
        try
        {
            ct.ThrowIfCancellationRequested();
            dialog.XamlRoot = Root;
            var visible = true;
            using var registration = ct.Register(() => window.DispatcherQueue.TryEnqueue(() =>
            {
                if (visible) dialog.Hide();
            }));
            try
            {
                var result = await dialog.ShowAsync();
                ct.ThrowIfCancellationRequested();
                return result == ContentDialogResult.Primary;
            }
            finally { visible = false; }
        }
        finally { dialogs.Release(); }
    }

    internal Task CheckAppUpdateAsync() => !CanUpdateApp ? Task.CompletedTask :
        RunAsync(T("Проверяем обновление приложения...", "Checking for app updates..."), ct => CheckSelfUpdateAsync(false, ct));

    private async Task<string> CheckSelfUpdateAsync(bool background, CancellationToken ct)
    {
        if (!selfUpdater.HasTrustedKeys)
        {
            SetAvailableAppVersion(null);
            LastSelfUpdateStatus = SelfUpdateStatus.Disabled;
            return T("Доверенный ключ обновлений не настроен. Обновление приложения отключено.", "Trusted update key is not configured. App updates are disabled.");
        }
        var executable = Environment.ProcessPath ?? throw new IOException(T("Путь к приложению недоступен.", "Application path is unavailable."));
        if (!background) Status = T("Проверяем и загружаем обновление приложения...", "Checking and downloading app update...");
        var result = await Task.Run(() => selfUpdater.CheckAndStageAsync(executable, ct, progress =>
        {
            if (background && progress.IsIndeterminate) return;
            if (background && !progress.IsIndeterminate) UpdateStatus(T("Загружаем обновление приложения...", "Downloading app update..."));
            ReportProgress(progress);
        }), ct);
        ResetProgress();
        LastSelfUpdateStatus = result.Status;
        SetAvailableAppVersion(result.Status == SelfUpdateStatus.Staged ? result.Envelope?.metadata?.version : null);
        if (result.Status != SelfUpdateStatus.Staged || result.PlanPath == null) return result.Message;
        var target = result.Envelope?.metadata?.version ?? T("новая версия", "new version");
        if (background && !AutomaticAppUpdates) return T($"Подготовлено обновление приложения до версии {target}.", $"App update staged for version {target}.");
        var notes = result.Envelope?.metadata?.notes;
        var changes = string.IsNullOrWhiteSpace(notes) ? "" :
            T("\n\nИзменения\n", "\n\nChanges\n") + (notes.Length <= 500 ? notes : notes.Substring(0, 500) + "...");
        if (!background && !await ConfirmAsync(T("Обновление приложения", "App update"),
            T(
                $"Подготовлена подписанная версия MediaChat {target}.{changes}\n\nПриложение закроется, установит обновление с проверкой подписи и запустится снова.",
                $"Signed MediaChat version {target} is ready.{changes}\n\nThe app will close, install the verified update, and restart."),
            ct, T("Установить", "Install")))
            return T("Установка обновления приложения отменена. Подготовленный файл сохранен.", "App update installation cancelled. The staged file was kept.");
        var helper = await Task.Run(() => selfUpdater.PrepareHelperCopy(executable), ct);
        ct.ThrowIfCancellationRequested();
        var start = new ProcessStartInfo(helper) { UseShellExecute = false };
        start.ArgumentList.Add(SelfUpdateApplier.ApplyArg);
        start.ArgumentList.Add(result.PlanPath);
        if (background && (!window.AppWindow.IsVisible ||
            window.AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized }))
            start.ArgumentList.Add(SelfUpdateApplier.BackgroundArg);
        if (!StartProcess(start)) return T("Не удалось запустить помощник обновления.", "Could not start the update helper.");
        Exit();
        return T($"Устанавливаем обновление приложения до версии {target}...", $"Installing app update to version {target}...");
    }

    private async Task CheckScheduledUpdatesAsync(bool originSwitch = false)
    {
        if (checkingUpdates || exiting || IsBusy || switchingOrigin && !originSwitch ||
            !ServerReady || !selfUpdater.HasTrustedKeys) return;
        checkingUpdates = true;
        try
        {
            if (AutomaticAppUpdates && !settingsOpen)
                await RunAsync(T("Проверяем обновление приложения...", "Checking for app updates..."), ct => CheckSelfUpdateAsync(true, ct),
                    background: true, originSwitch: originSwitch);
            else
                await ProbeAppUpdateAsync();
        }
        finally { checkingUpdates = false; }
    }

    private async Task ProbeAppUpdateAsync()
    {
        var updater = selfUpdater;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(originLifetime.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(8));
        try
        {
            var (envelope, _) = await updater.FetchAndVerifyAsync(timeout.Token);
            if (!ReferenceEquals(updater, selfUpdater) || exiting || timeout.IsCancellationRequested) return;
            var current = SelfUpdateVerifier.NormalizeVersion(typeof(DesktopController).Assembly.GetName().Version);
            var available = SelfUpdateVerifier.NormalizeVersion(SelfUpdateVerifier.ParseStrictVersion(envelope.metadata.version));
            SetAvailableAppVersion(available > current ? envelope.metadata.version : null);
        }
        catch (Exception ex) when (ex is SelfUpdateException or HttpRequestException or IOException or OperationCanceledException or ObjectDisposedException)
        {
            if (ReferenceEquals(updater, selfUpdater) && !exiting) SetAvailableAppVersion(null);
        }
    }

    private async Task RunAsync(string progress, Func<CancellationToken, Task<string>> action, bool background = false,
        bool originSwitch = false, bool isMediaChat = false)
    {
        if (exiting || IsBusy || switchingOrigin && !originSwitch) return;
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        activeCompletion = completion;
        active = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        var ct = active.Token;
        if (progress != null)
        {
            Status = progress;
            if (background) tray?.SetStatus(T("проверка обновлений...", "checking for updates..."));
        }
        RefreshState();
        try
        {
            var message = await action(ct);
            if (exiting || message == null) return;
            Status = message;
            if (!background) return;
            tray?.SetStatus(message);
            if (!window.AppWindow.IsVisible && (message.Contains("Обновлено файлов:") ||
                message.Contains("Подготовлено обновление приложения") ||
                message.Contains("Updated files:") ||
                message.Contains("App update staged"))) tray?.Notify(message);
        }
        catch (GameRunningException ex)
        {
            if (exiting) return;
            Status = ex.Message;
            tray?.SetStatus(T("обновление отложено (закройте игру)", "update deferred (close the game)"));
            var alreadyNotified = isMediaChat ? deferredMediaChatNotified : deferredNotified;
            if (background && !window.AppWindow.IsVisible && !alreadyNotified)
            {
                if (isMediaChat) deferredMediaChatNotified = true;
                else deferredNotified = true;
                tray?.Notify(ex.Message);
            }
        }
        catch (Exception ex)
        {
            if (exiting) return;
            if (ex is ApiError error && error.Status == HttpStatusCode.Unauthorized)
            {
                var folder = session?.Folder;
                ClearSession();
                try { await Task.Run(() => { broker.Remove(folder); storage.Forget(); }); }
                catch { }
            }
            Status = ct.IsCancellationRequested ? T("Операция отменена.", "Operation cancelled.")
                : ex is OperationCanceledException ? T("Сервер не ответил вовремя.", "The server did not respond in time.") : ex.Message;
            if (background)
            {
                tray?.SetStatus(T("ошибка обновления", "update error"));
                if (!window.AppWindow.IsVisible) tray?.Notify(Status, warning: true);
            }
        }
        finally
        {
            active.Dispose();
            active = null;
            activeCompletion = null;
            ResetProgress();
            completion.TrySetResult();
            if (exiting) window.Close();
            else RefreshState();
        }
    }

    private void ResetDeferral()
    {
        deferredPackFolder = null;
        deferredNotified = false;
    }

    private void ResetMediaChatDeferral()
    {
        deferredMediaChatFolder = null;
        deferredMediaChatNotified = false;
    }

    internal void Cancel() => active?.Cancel();

    internal void Restore()
    {
        if (exiting) return;
        if (!window.AppWindow.IsVisible) window.AppWindow.Show(activateWindow: false);
        if (window.AppWindow.Presenter is OverlappedPresenter presenter && presenter.State == OverlappedPresenterState.Minimized)
            presenter.Restore();
        window.Activate();
    }

    private void Hide()
    {
        if (!exiting && tray?.Available == true) window.AppWindow.Hide();
    }

    private void Exit()
    {
        if (exiting) return;
        exiting = true;
        lifetime.Cancel();
        if (active == null) window.Close();
        else RefreshState();
    }

    private void DisposeOnClose()
    {
        if (closed) return;
        closed = true;
        exiting = true;
        timer.Stop();
        gameTimer.Stop();
        profileTimer.Stop();
        lifetime.Cancel();
        javaScan?.Dispose();
        telemetryLifetime?.Dispose();
        tray?.Dispose();
        Disconnect();
        lifetime.Dispose();
    }

    private static bool StartProcess(ProcessStartInfo start)
    {
        using var process = Process.Start(start);
        return process != null;
    }
}
