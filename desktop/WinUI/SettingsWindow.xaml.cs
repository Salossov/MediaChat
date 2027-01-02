using System;
using System.Collections.Specialized;
using System.ComponentModel;
using System.Linq;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.Graphics;
using Windows.System;

namespace MediaChat;

public sealed partial class SettingsWindow : Window
{
    private bool closingWithMain;
    private bool updatingJavaChoice;
    private bool updatingLanguageChoice;
    private bool updatingChatNameChoice;
    private bool javaRefreshPending;
    private bool closed;
    private FrameworkElement selectedPane;

    internal DesktopController Controller { get; }
    internal Grid Root => Shell;

    internal SettingsWindow(MainWindow main)
    {
        Controller = main.Controller;
        InitializeComponent();
        Controller.PropertyChanged += ControllerChanged;
        Controller.JavaReleases.CollectionChanged += JavaReleasesChanged;
        Address.Text = Controller.HasConfiguredOrigin || Controller.ServerReady ? Controller.Origin : string.Empty;
        UpdateAddressTooltip();
        UpdateAddressError();
        UpdateJavaCatalogMessage();
        UpdateInstalledJavaMessage();
        RefreshJavaCatalog();
        RefreshControls();
        RefreshLocalizedRuntimeText();
        Navigation.SelectedItem = Controller.IsAuthenticated ? BuildNav : ConnectionNav;
        MainWindow.ConfigureTitleBar(this, Shell, TitleArea, DragArea, LeftCaptionInset, RightCaptionInset);

        var area = DisplayArea.GetFromWindowId(main.AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        var scale = MainWindow.GetScale(main);
        var width = Math.Min(MainWindow.Scale(826, scale), area.Width);
        var height = Math.Min(MainWindow.Scale(640, scale), area.Height);
        AppWindow.MoveAndResize(new RectInt32(area.X + (area.Width - width) / 2, area.Y + (area.Height - height) / 2, width, height));
        SetMinimumSize(area, scale);
        Shell.Loaded += (_, _) =>
        {
            var root = Shell.XamlRoot;
            root.Changed += (_, _) => DispatcherQueue.TryEnqueue(() =>
            {
                if (!closed && MainWindow.IsWindowReadyForLayout(this))
                    SetMinimumSize(DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea,
                        root.RasterizationScale);
            });
        };
        AppWindow.Closing += (_, args) =>
        {
            if (!closingWithMain && Controller.IsBusy) args.Cancel = true;
        };
        Closed += (_, _) =>
        {
            closed = true;
            Controller.PropertyChanged -= ControllerChanged;
            Controller.JavaReleases.CollectionChanged -= JavaReleasesChanged;
        };
    }

    private void SetMinimumSize(RectInt32 area, double scale)
    {
        if (AppWindow.Presenter is not OverlappedPresenter presenter) return;
        var width = Math.Min(MainWindow.Scale(690, scale), area.Width);
        var height = Math.Min(MainWindow.Scale(390, scale), area.Height);
        if (presenter.PreferredMinimumWidth != width) presenter.PreferredMinimumWidth = width;
        if (presenter.PreferredMinimumHeight != height) presenter.PreferredMinimumHeight = height;
    }

    internal void Restore()
    {
        if (!AppWindow.IsVisible) AppWindow.Show(activateWindow: false);
        if (AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } presenter)
            presenter.Restore();
        Activate();
    }

    internal void ShowUpdate(string section)
    {
        if (section == "launcher")
        {
            Navigation.SelectedItem = LauncherNav;
            return;
        }
        var (item, action) = section switch
        {
            "build" => (BuildNav, PackUpdateAction),
            "mediachat" => (MediaChatNav, MediaChatUpdateAction),
            _ => (UpdatesNav, AppUpdateAction)
        };
        Navigation.SelectedItem = item;
        DispatcherQueue.TryEnqueue(() =>
        {
            if (closed || !ReferenceEquals(Navigation.SelectedItem, item)) return;
            action.Focus(FocusState.Programmatic);
            action.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
        });
    }

    internal void CloseFromMain()
    {
        closingWithMain = true;
        Close();
    }

    private async void Navigate(NavigationView sender, NavigationViewSelectionChangedEventArgs args)
    {
        if (args.SelectedItemContainer?.Tag is not string section) return;
        var pane = section switch
        {
            "connection" => ConnectionPane,
            "account" => AccountPane,
            "build" => BuildPane,
            "mediachat" => MediaChatPane,
            "launcher" => LauncherPane,
            "diagnostics" => DiagnosticsPane,
            _ => UpdatesPane
        };
        if (selectedPane != null) selectedPane.Visibility = Visibility.Collapsed;
        selectedPane = pane;
        pane.Visibility = Visibility.Visible;
        SectionScroll.ChangeView(null, 0, null, disableAnimation: true);
        if (pane == LauncherPane) await Controller.EnsureJavaCatalogAsync();
        if (pane == DiagnosticsPane && string.IsNullOrWhiteSpace(VoiceHost.Text)) VoiceHost.Text = Controller.VoiceChatHost();
    }

    private void ControllerChanged(object sender, PropertyChangedEventArgs args)
    {
        switch (args.PropertyName)
        {
            case nameof(DesktopController.Origin):
                Address.Text = Controller.Origin;
                UpdateAddressError();
                break;
            case nameof(DesktopController.ServerError):
                UpdateAddressError();
                if (AddressError.Visibility == Visibility.Visible && selectedPane == ConnectionPane)
                {
                    Address.Focus(FocusState.Programmatic);
                    MainWindow.Announce(AddressError);
                }
                break;
            case nameof(DesktopController.ConnectionStatus):
                UpdateAddressFeedback();
                MainWindow.Announce(ConnectionText);
                break;
            case nameof(DesktopController.CanApplyOrigin):
                UpdateAddressFeedback();
                break;
            case nameof(DesktopController.JavaCatalogStatus):
                UpdateJavaCatalogMessage();
                break;
            case nameof(DesktopController.InstalledJavaStatus):
                UpdateInstalledJavaMessage();
                break;
            case nameof(DesktopController.Language):
                RefreshLocalizedRuntimeText();
                break;
            case nameof(DesktopController.ChatNameStyle):
            case nameof(DesktopController.AccountName):
            case nameof(DesktopController.AccountMinecraftName):
            case nameof(DesktopController.AccountNameColors):
                RefreshChatNameControls();
                break;
            case nameof(DesktopController.IsBusy):
            case nameof(DesktopController.HasProgress):
            case nameof(DesktopController.IsProgressIndeterminate):
            case nameof(DesktopController.ProgressPercent):
            case nameof(DesktopController.ProgressDetail):
            case nameof(DesktopController.IsReady):
            case nameof(DesktopController.IsAuthenticated):
            case nameof(DesktopController.AccountHandle):
            case nameof(DesktopController.AccountId):
            case nameof(DesktopController.PackName):
            case nameof(DesktopController.ServerReady):
            case nameof(DesktopController.SelectedPath):
            case nameof(DesktopController.SelectedLauncher):
            case nameof(DesktopController.LauncherArchiveFormat):
            case nameof(DesktopController.IsPrismLauncher):
            case nameof(DesktopController.SupportsArchiveExport):
            case nameof(DesktopController.ShowsDirectFolderFallbackHint):
            case nameof(DesktopController.CanBrowseProfile):
            case nameof(DesktopController.ShowLoaderNotice):
                RefreshControls();
                break;
            case nameof(DesktopController.Status):
                StatusText.Text = Controller.Status;
                RefreshStatus();
                MainWindow.Announce(StatusText);
                break;
        }
    }

    private void RefreshControls()
    {
        var canSelect = Controller.IsReady && Controller.IsAuthenticated;
        SendDiagnosticLogButton.IsEnabled = canSelect;
        PackNameText.Visibility = string.IsNullOrWhiteSpace(Controller.PackName) ? Visibility.Collapsed : Visibility.Visible;
        var launcherSelected = Controller.SelectedLauncher != null;
        var prism = Controller.IsPrismLauncher;
        var export = Controller.SupportsArchiveExport;
        ProfileSelector.IsEnabled = DiscoverButton.IsEnabled = canSelect && launcherSelected;
        BrowseButton.IsEnabled = Controller.CanBrowseProfile;
        BrowseButton.Visibility = Controller.IsAuthenticated ? Visibility.Visible : Visibility.Collapsed;
        PrismImport.Visibility = Controller.IsAuthenticated && prism ? Visibility.Visible : Visibility.Collapsed;
        ArchiveExport.Visibility = Controller.IsAuthenticated && export ? Visibility.Visible : Visibility.Collapsed;
        DirectFolderHint.Visibility = Controller.ShowsDirectFolderFallbackHint ? Visibility.Visible : Visibility.Collapsed;
        RefreshJavaControls();
        RefreshLanguageControls();
        RefreshChatNameControls();
        BuildSignInHint.Visibility = Controller.IsAuthenticated ? Visibility.Collapsed : Visibility.Visible;
        BuildLauncherHint.Visibility = Controller.IsAuthenticated && !launcherSelected ? Visibility.Visible : Visibility.Collapsed;
        MediaChatSignInHint.Visibility = Controller.IsAuthenticated ? Visibility.Collapsed : Visibility.Visible;
        MediaChatInstanceHint.Visibility = Controller.IsAuthenticated && string.IsNullOrEmpty(Controller.SelectedPath)
            ? Visibility.Visible : Visibility.Collapsed;
        MediaChatProfileDetails.Visibility = Controller.IsAuthenticated && !string.IsNullOrEmpty(Controller.SelectedPath)
            ? Visibility.Visible : Visibility.Collapsed;
        MediaChatLoaderNoticeBar.Visibility = Controller.ShowLoaderNotice ? Visibility.Visible : Visibility.Collapsed;
        AccountAction.IsEnabled = Controller.IsReady && Controller.ServerReady;
        AccountHandleText.Visibility = Controller.IsAuthenticated && !string.IsNullOrEmpty(Controller.AccountHandle)
            ? Visibility.Visible : Visibility.Collapsed;
        AccountIdPanel.Visibility = Controller.IsAuthenticated && !string.IsNullOrEmpty(Controller.AccountId)
            ? Visibility.Visible : Visibility.Collapsed;
        ProfileDetails.Visibility = string.IsNullOrEmpty(Controller.SelectedPath) ? Visibility.Collapsed : Visibility.Visible;
        LoaderNoticeBar.Visibility = Controller.ShowLoaderNotice ? Visibility.Visible : Visibility.Collapsed;
        var hasLauncherPath = !string.IsNullOrEmpty(Controller.SelectedLauncher?.ExecutablePath);
        LauncherPathLink.Visibility = hasLauncherPath ? Visibility.Visible : Visibility.Collapsed;
        LauncherPathEmpty.Visibility = hasLauncherPath ? Visibility.Collapsed : Visibility.Visible;
        RefreshStatus();
        UpdateAddressFeedback();
    }

    private void RefreshStatus()
    {
        var busy = Controller.IsBusy;
        var hasProgress = Controller.HasProgress;
        Activity.IsActive = busy && !hasProgress;
        Activity.Visibility = busy && !hasProgress ? Visibility.Visible : Visibility.Collapsed;
        OperationProgressBar.Visibility = hasProgress ? Visibility.Visible : Visibility.Collapsed;
        OperationProgressBar.IsIndeterminate = Controller.IsProgressIndeterminate;
        if (!Controller.IsProgressIndeterminate) OperationProgressBar.Value = Controller.ProgressPercent;
        ProgressDetailText.Text = Controller.ProgressDetail;
        ProgressDetailText.Visibility = hasProgress && !string.IsNullOrEmpty(Controller.ProgressDetail)
            ? Visibility.Visible : Visibility.Collapsed;
        CancelOperation.Visibility = busy ? Visibility.Visible : Visibility.Collapsed;
        StatusBar.Visibility = busy || !string.IsNullOrWhiteSpace(StatusText.Text) ? Visibility.Visible : Visibility.Collapsed;
    }

    private void UpdateJavaCatalogMessage()
    {
        JavaCatalogMessage.Text = Controller.JavaCatalogStatus;
        JavaCatalogMessage.Visibility = string.IsNullOrWhiteSpace(JavaCatalogMessage.Text) ? Visibility.Collapsed : Visibility.Visible;
        MainWindow.Announce(JavaCatalogMessage);
    }

    private void UpdateInstalledJavaMessage()
    {
        InstalledJavaMessage.Text = Controller.InstalledJavaStatus;
        InstalledJavaMessage.Visibility = string.IsNullOrWhiteSpace(InstalledJavaMessage.Text) ? Visibility.Collapsed : Visibility.Visible;
        MainWindow.Announce(InstalledJavaMessage);
    }

    private void JavaReleasesChanged(object sender, NotifyCollectionChangedEventArgs args)
    {
        if (javaRefreshPending) return;
        javaRefreshPending = DispatcherQueue.TryEnqueue(() =>
        {
            javaRefreshPending = false;
            if (!closed) RefreshJavaCatalog();
        });
    }

    private void RefreshJavaCatalog()
    {
        var previous = JavaExact.SelectedItem as JavaRelease ?? Controller.SelectedJavaRelease;
        var vendors = Controller.JavaReleases.Select(release => release.Vendor).Distinct(StringComparer.Ordinal).ToArray();
        var vendor = previous?.Vendor;
        if (!vendors.Contains(vendor))
            vendor = vendors.FirstOrDefault(name => name == "GraalVM") ??
                vendors.FirstOrDefault(name => name.StartsWith("GraalVM ", StringComparison.Ordinal)) ??
                Controller.JavaReleases.FirstOrDefault(release => release.Major == 21)?.Vendor ?? vendors.FirstOrDefault();
        updatingJavaChoice = true;
        try
        {
            JavaVendor.ItemsSource = vendors;
            JavaVendor.SelectedItem = vendor;
            UpdateJavaMajors(vendor, previous);
        }
        finally { updatingJavaChoice = false; }
        SaveJavaChoice();
    }

    private void UpdateJavaMajors(string vendor, JavaRelease previous)
    {
        var majors = Controller.JavaReleases.Where(release => release.Vendor == vendor)
            .Select(release => release.Major).Distinct().OrderByDescending(major => major).ToArray();
        var preferredMajor = previous?.Major ?? 21;
        var major = majors.Contains(preferredMajor) ? preferredMajor : majors.Contains(21) ? 21 : majors.FirstOrDefault();
        JavaMajor.ItemsSource = majors;
        JavaMajor.SelectedItem = major > 0 ? major : null;
        UpdateJavaPatches(vendor, major, previous?.Selector);
    }

    private void UpdateJavaPatches(string vendor, int major, string preferred)
    {
        var releases = Controller.JavaReleases.Where(release => release.Vendor == vendor && release.Major == major).ToArray();
        JavaExact.ItemsSource = releases;
        JavaExact.SelectedItem = releases.FirstOrDefault(release => release.Selector == preferred) ?? releases.FirstOrDefault();
    }

    private void SelectJavaVendor(object sender, SelectionChangedEventArgs args)
    {
        if (updatingJavaChoice) return;
        updatingJavaChoice = true;
        try { UpdateJavaMajors(JavaVendor.SelectedItem as string, JavaExact.SelectedItem as JavaRelease); }
        finally { updatingJavaChoice = false; }
        SaveJavaChoice();
    }

    private void SelectJavaMajor(object sender, SelectionChangedEventArgs args)
    {
        if (updatingJavaChoice) return;
        updatingJavaChoice = true;
        try { UpdateJavaPatches(JavaVendor.SelectedItem as string, JavaMajor.SelectedItem as int? ?? 0, preferred: null); }
        finally { updatingJavaChoice = false; }
        SaveJavaChoice();
    }

    private void SelectJavaExact(object sender, SelectionChangedEventArgs args)
    {
        if (!updatingJavaChoice) SaveJavaChoice();
    }

    private void SaveJavaChoice()
    {
        Controller.SelectedJavaRelease = JavaExact.SelectedItem as JavaRelease;
        RefreshJavaControls();
    }

    private void RefreshJavaControls()
    {
        JavaVendor.IsEnabled = Controller.IsReady && JavaVendor.Items.Count > 0;
        JavaMajor.IsEnabled = Controller.IsReady && JavaMajor.Items.Count > 0;
        JavaExact.IsEnabled = Controller.IsReady && JavaExact.Items.Count > 0;
    }

    private bool MatchesVerifiedAddress => Controller.ServerReady &&
        !string.IsNullOrEmpty(Controller.Origin) &&
        string.Equals(Address.Text, Controller.Origin, StringComparison.Ordinal);

    private void UpdateAddressTooltip() =>
        ToolTipService.SetToolTip(Address, string.IsNullOrWhiteSpace(Address.Text) ? null : Address.Text);

    private void AddressChanged(object sender, TextChangedEventArgs args)
    {
        if (AddressError == null) return;
        AddressError.Visibility = Visibility.Collapsed;
        UpdateAddressTooltip();
        UpdateAddressFeedback();
    }

    private void UpdateAddressError()
    {
        AddressError.Text = Controller.ServerError;
        AddressError.Visibility = string.IsNullOrEmpty(Controller.ServerError) ? Visibility.Collapsed : Visibility.Visible;
        UpdateAddressFeedback();
    }

    private string T(string russian, string english) => Controller.L(russian, english, Controller.Language);

    private void RefreshLocalizedRuntimeText()
    {
        Title = T("Настройки MediaChat", "MediaChat Settings");
        RefreshLanguageControls();
        RefreshChatNameControls();
        UpdateAddressFeedback();
        RefreshLocationLinks();
    }

    private void RefreshLanguageControls()
    {
        var language = string.Equals(Controller.Language, "en", StringComparison.OrdinalIgnoreCase) ? "en" : "ru";
        updatingLanguageChoice = true;
        try
        {
            LanguageChoice.SelectedItem = language == "en" ? LanguageEnglishOption : LanguageRussianOption;
        }
        finally { updatingLanguageChoice = false; }
    }

    private void RefreshChatNameControls()
    {
        var authenticated = Controller.IsAuthenticated;
        var canEdit = authenticated && Controller.IsReady;
        var colors = Controller.AccountNameColors;
        MainWindow.SetPlayerName(AccountNameText, Controller.AccountName, colors);
        ChatNameDisplayOption.IsEnabled = canEdit;
        ChatNameMinecraftOption.IsEnabled = canEdit;
        ChatNameAuthHint.Visibility = authenticated ? Visibility.Collapsed : Visibility.Visible;

        var useMinecraft = string.Equals(Controller.ChatNameStyle, "minecraft", StringComparison.OrdinalIgnoreCase);
        updatingChatNameChoice = true;
        try
        {
            ChatNameDisplayOption.IsChecked = !useMinecraft;
            ChatNameMinecraftOption.IsChecked = useMinecraft;
        }
        finally { updatingChatNameChoice = false; }

        if (!authenticated)
        {
            ChatNameDisplayPreview.Visibility = Visibility.Collapsed;
            ChatNameMinecraftPreview.Visibility = Visibility.Collapsed;
            return;
        }

        MainWindow.SetPlayerName(ChatNameDisplayPreview, Controller.AccountName, colors, T("Текущее: ", "Current: "));
        ChatNameDisplayPreview.Visibility = string.IsNullOrWhiteSpace(Controller.AccountName)
            ? Visibility.Collapsed : Visibility.Visible;

        if (string.IsNullOrWhiteSpace(Controller.AccountMinecraftName))
            MainWindow.SetPlayerName(ChatNameMinecraftPreview, T("Ник Minecraft не указан", "Minecraft name not available"), []);
        else
            MainWindow.SetPlayerName(ChatNameMinecraftPreview, Controller.AccountMinecraftName, colors, T("Текущий: ", "Current: "));
        ChatNameMinecraftPreview.Visibility = Visibility.Visible;
    }

    private void RefreshLocationLinks()
    {
        ServerLink.RefreshLocalization();
        BuildSelectedPathLink.RefreshLocalization();
        MediaChatSelectedPathLink.RefreshLocalization();
        LauncherPathLink.RefreshLocalization();
        ApplicationPathLink.RefreshLocalization();
        RefreshLocationLinksInTree(InstalledJavaList?.ItemsPanelRoot);
    }

    private static void RefreshLocationLinksInTree(DependencyObject root)
    {
        if (root == null) return;
        if (root is LocationLink link)
        {
            link.RefreshLocalization();
            return;
        }
        var count = VisualTreeHelper.GetChildrenCount(root);
        for (var i = 0; i < count; i++) RefreshLocationLinksInTree(VisualTreeHelper.GetChild(root, i));
    }

    private void UpdateAddressFeedback()
    {
        ApplyServer.IsEnabled = Controller.CanApplyOrigin && !string.IsNullOrWhiteSpace(Address.Text);
        var edited = Controller.ServerReady && Controller.CanApplyOrigin &&
            !string.Equals(Address.Text, Controller.Origin, StringComparison.Ordinal);
        ConnectionText.Text = edited ? T("Изменения не применены", "Changes not applied") :
            string.IsNullOrEmpty(Controller.ConnectionStatus) ? T("Сервер не подключен", "Server not connected") : Controller.ConnectionStatus;
        ConnectionText.Visibility = AddressError.Visibility == Visibility.Visible ? Visibility.Collapsed : Visibility.Visible;
        var showServerLink = AddressError.Visibility != Visibility.Visible &&
            Controller.CanApplyOrigin && MatchesVerifiedAddress;
        ServerLink.Location = showServerLink ? Controller.Origin : string.Empty;
        ServerLink.Visibility = showServerLink ? Visibility.Visible : Visibility.Collapsed;
    }

    private async void AddressKeyDown(object sender, KeyRoutedEventArgs args)
    {
        if (args.Key != VirtualKey.Enter) return;
        args.Handled = true;
        if (ApplyServer.IsEnabled) await Controller.ApplyOriginAsync(Address.Text);
    }

    private async void ApplyAddress(object sender, RoutedEventArgs args) => await Controller.ApplyOriginAsync(Address.Text);
    private async void Authenticate(object sender, RoutedEventArgs args) => await Controller.AuthenticateAsync();
    private async void Discover(object sender, RoutedEventArgs args) => await Controller.DiscoverAsync();
    private async void Browse(object sender, RoutedEventArgs args) => await Controller.BrowseAsync();
    private async void DiscoverLaunchers(object sender, RoutedEventArgs args) => await Controller.DiscoverLaunchersAsync();
    private async void ImportPrism(object sender, RoutedEventArgs args) => await Controller.ImportPrismAsync();
    private async void ConfigureBroker(object sender, RoutedEventArgs args) => await Controller.ConfigureSelectedBrokerAsync();
    private async void ClearInstance(object sender, RoutedEventArgs args) => await Controller.ClearInstanceAsync();
    private async void ExportArchive(object sender, RoutedEventArgs args) => await Controller.ExportArchiveAsync();
    private async void InstallJava(object sender, RoutedEventArgs args) => await Controller.InstallJavaAsync();
    private async void Play(object sender, RoutedEventArgs args) => await Controller.PlayAsync();
    private async void Install(object sender, RoutedEventArgs args) => await Controller.InstallAsync(repairMissing: Controller.CanRepairPack);
    private async void InstallMediaChat(object sender, RoutedEventArgs args) => await Controller.InstallMediaChatAsync();
    private async void ConfigureOptional(object sender, RoutedEventArgs args) => await Controller.ConfigureOptionalAsync();
    private async void ChooseLauncher(object sender, RoutedEventArgs args) => await Controller.ChooseLauncherAsync();
    private async void ClearLauncher(object sender, RoutedEventArgs args) => await Controller.ClearLauncherAsync();
    private async void CheckAppUpdate(object sender, RoutedEventArgs args) => await Controller.CheckAppUpdateAsync();
    private async void TestVoiceChat(object sender, RoutedEventArgs args)
    {
        var port = VoicePort.Value;
        await Controller.TestVoiceChatAsync(VoiceHost.Text, double.IsFinite(port) && port == Math.Floor(port) ? (int)port : 0);
    }
    private async void SendDiagnosticLog(object sender, RoutedEventArgs args) => await Controller.SendMinecraftLogAsync();
    private void Cancel(object sender, RoutedEventArgs args) => Controller.Cancel();
    private void OpenAccountSection(object sender, RoutedEventArgs args) => Navigation.SelectedItem = AccountNav;
    private void OpenBuildSection(object sender, RoutedEventArgs args) => Navigation.SelectedItem = BuildNav;
    private void OpenLauncherSection(object sender, RoutedEventArgs args) => Navigation.SelectedItem = LauncherNav;

    private async void SelectLauncher(object sender, SelectionChangedEventArgs args)
    {
        if (sender is not ComboBox box) return;
        if (box.SelectedItem is not LauncherOption launcher || launcher == Controller.SelectedLauncher) return;
        await Controller.SelectLauncherAsync(launcher);
        box.SelectedItem = Controller.SelectedLauncher;
    }

    private async void SelectInstance(object sender, SelectionChangedEventArgs args)
    {
        if (ProfileSelector.SelectedItem is not Profile profile || profile == Controller.SelectedProfile) return;
        await Controller.SelectInstanceAsync(profile);
        ProfileSelector.SelectedItem = Controller.SelectedProfile;
    }

    private async void SetAutomaticMods(object sender, RoutedEventArgs args)
    {
        await Controller.SetAutomaticAsync(AutomaticMods.IsChecked == true);
        AutomaticMods.IsChecked = Controller.Automatic;
    }

    private async void SetAutomaticMediaChat(object sender, RoutedEventArgs args)
    {
        await Controller.SetAutomaticMediaChatAsync(AutomaticMediaChatMod.IsChecked == true);
        AutomaticMediaChatMod.IsChecked = Controller.AutomaticMediaChat;
    }

    private async void SetLivePacks(object sender, RoutedEventArgs args)
    {
        await Controller.SetAllowLivePacksAsync(LivePacks.IsChecked == true);
        LivePacks.IsChecked = Controller.AllowLivePacks;
    }

    private async void SetAutomaticApp(object sender, RoutedEventArgs args)
    {
        await Controller.SetAutomaticAppUpdatesAsync(AutomaticApp.IsChecked == true);
        AutomaticApp.IsChecked = Controller.AutomaticAppUpdates;
    }

    private async void SelectLanguage(object sender, SelectionChangedEventArgs args)
    {
        if (updatingLanguageChoice || LanguageChoice.SelectedItem is not ComboBoxItem { Tag: string language }) return;
        if (string.Equals(language, Controller.Language, StringComparison.OrdinalIgnoreCase)) return;
        LanguageChoice.IsEnabled = false;
        try { await Controller.SetLanguageAsync(language); }
        finally
        {
            if (!closed)
            {
                RefreshLocalizedRuntimeText();
                LanguageChoice.IsEnabled = true;
            }
        }
    }

    private async void SelectChatNameStyle(object sender, RoutedEventArgs args)
    {
        if (updatingChatNameChoice || sender is not RadioButton { Tag: string style }) return;
        if (!Controller.IsAuthenticated || !Controller.IsReady)
        {
            RefreshChatNameControls();
            return;
        }
        if (string.Equals(style, Controller.ChatNameStyle, StringComparison.OrdinalIgnoreCase)) return;
        await Controller.SetChatNameStyleAsync(style);
        RefreshChatNameControls();
    }

    private async void SetBackgroundService(object sender, RoutedEventArgs args)
    {
        await Controller.SetBackgroundServiceAsync(BackgroundService.IsChecked == true);
        BackgroundService.IsChecked = Controller.BackgroundServiceEnabled;
    }
}
