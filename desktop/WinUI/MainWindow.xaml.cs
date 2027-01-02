using System;
using System.ComponentModel;
using System.Globalization;
using System.Runtime.InteropServices;
using Microsoft.UI;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.Graphics;
using Windows.System;
using Windows.UI.ViewManagement;

namespace MediaChat;

public sealed partial class MainWindow : Window
{
    private const int CompactWidth = 428;
    private const int AccountHeight = 160;
    private const int AccountBusyHeight = 246;
    private const int ConnectHeight = 196;
    private const int SignInHeight = 244;
    private const int PendingLoginHeight = 300;
    private const int UpdateFeedbackHeight = 60;

    private SettingsWindow settings;
    private bool loginStartedHere;
    private bool loginPendingHere;
    private int fittedHeight;

    internal DesktopController Controller { get; }
    internal FrameworkElement InteractionRoot => ReadySettings?.Root ?? Shell;
    internal WindowId InteractionWindowId => ReadySettings?.AppWindow.Id ?? AppWindow.Id;

    private SettingsWindow ReadySettings => settings?.Root.XamlRoot != null ? settings : null;

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr window);

    internal static double GetScale(Window window) => window.Content?.XamlRoot?.RasterizationScale ??
        Math.Max(1, GetDpiForWindow(WinRT.Interop.WindowNative.GetWindowHandle(window)) / 96.0);

    internal static int Scale(int value, double scale) => (int)Math.Ceiling(value * scale);

    public MainWindow()
    {
        InitializeComponent();
        Controller = new DesktopController(this);
        Controller.PropertyChanged += ControllerChanged;
        Shell.Language = Controller.Language;
        Address.Text = Controller.HasConfiguredOrigin ? Controller.Origin : string.Empty;
        UpdateAddressTooltip();
        UpdateAddressError();
        ConfigureWindow();
        RefreshAccountNames();
        RefreshVisibleState();
        Closed += (_, _) =>
        {
            Controller.PropertyChanged -= ControllerChanged;
            settings?.CloseFromMain();
        };
    }

    private void ConfigureWindow()
    {
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            presenter.IsResizable = false;
            presenter.IsMaximizable = false;
        }
        if (ConfigureTitleBar(this, Shell, TitleArea, DragArea, LeftCaptionInset, RightCaptionInset))
        {
            FallbackSettings.Visibility = Visibility.Collapsed;
        }
        else
        {
            AccountCard.Margin = new Thickness(0, 4, 36, 0);
        }

        FitStage(center: true);
        Activated += async (_, args) =>
        {
            if (args.WindowActivationState != WindowActivationState.Deactivated)
            {
                DispatcherQueue.TryEnqueue(() => FitStage());
                await Controller.RefreshProfileAsync();
            }
        };
        Shell.Loaded += (_, _) =>
        {
            var root = Shell.XamlRoot;
            var scale = root.RasterizationScale;
            root.Changed += (_, _) =>
            {
                if (Math.Abs(scale - root.RasterizationScale) > 0.001)
                {
                    scale = root.RasterizationScale;
                    FitStage(force: true);
                }
            };
            if (!Controller.HasConfiguredOrigin) Address.Focus(FocusState.Programmatic);
        };
    }

    internal static bool ConfigureTitleBar(Window window, FrameworkElement shell, FrameworkElement title,
        FrameworkElement dragArea, ColumnDefinition leftInset, ColumnDefinition rightInset)
    {
        if (!AppWindowTitleBar.IsCustomizationSupported()) return false;
        var titleBar = window.AppWindow.TitleBar;
        window.ExtendsContentIntoTitleBar = true;
        if (OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000))
            titleBar.PreferredHeightOption = TitleBarHeightOption.Tall;
        title.Visibility = Visibility.Visible;
        window.SetTitleBar(dragArea);
        var closed = false;
        var updateQueued = false;
        window.Closed += (_, _) => closed = true;
        shell.ActualThemeChanged += (_, _) => QueueTitleBarUpdate();
        shell.Loaded += (_, _) =>
        {
            shell.XamlRoot.Changed += (_, _) => QueueTitleBarUpdate();
            QueueTitleBarUpdate();
        };
        window.AppWindow.Changed += (_, args) =>
        {
            if (args.DidSizeChange || args.DidPresenterChange || args.DidVisibilityChange) QueueTitleBarUpdate();
        };
        return true;

        void QueueTitleBarUpdate()
        {
            if (closed || updateQueued) return;
            updateQueued = window.DispatcherQueue.TryEnqueue(() =>
            {
                updateQueued = false;
                if (closed || !IsWindowReadyForLayout(window)) return;
                UpdateInsets();
                UpdateColors();
            });
        }

        void UpdateInsets()
        {
            if (shell.XamlRoot is not { } root) return;
            leftInset.Width = new GridLength(titleBar.LeftInset / root.RasterizationScale);
            rightInset.Width = new GridLength(titleBar.RightInset / root.RasterizationScale);
            if (titleBar.Height > 0) title.Height = Math.Max(40, titleBar.Height / root.RasterizationScale);
        }

        void UpdateColors()
        {
            var highContrast = new AccessibilitySettings().HighContrast;
            titleBar.ButtonBackgroundColor = titleBar.ButtonInactiveBackgroundColor = highContrast ? null : Colors.Transparent;
            titleBar.ButtonForegroundColor = highContrast ? null :
                shell.ActualTheme == ElementTheme.Dark ? Colors.White : Colors.Black;
            titleBar.ButtonInactiveForegroundColor = highContrast ? null : Colors.Gray;
        }
    }

    internal static bool IsWindowReadyForLayout(Window window) =>
        window.AppWindow.IsVisible && window.AppWindow.Presenter is not OverlappedPresenter
            { State: OverlappedPresenterState.Minimized };

    private bool MatchesVerifiedAddress => Controller.ServerReady &&
        !string.IsNullOrEmpty(Controller.Origin) &&
        string.Equals(Address.Text, Controller.Origin, StringComparison.Ordinal);

    private void UpdateAddressTooltip() =>
        ToolTipService.SetToolTip(Address, string.IsNullOrWhiteSpace(Address.Text) ? null : Address.Text);

    private int DesiredHeight() =>
        (Controller.IsAuthenticated ? (Controller.HasProgress ? AccountBusyHeight : AccountHeight) + 52 +
            (PrimaryPlayDetail.Visibility == Visibility.Visible ? 36 : 0) :
        loginStartedHere ? PendingLoginHeight :
        MatchesVerifiedAddress ? SignInHeight : ConnectHeight) +
        (UpdateFeedback.Visibility == Visibility.Visible ? UpdateFeedbackHeight : 0);

    private void FitStage(bool center = false, bool force = false)
    {
        if (!center && !IsWindowReadyForLayout(this)) return;
        var height = DesiredHeight();
        if (height == fittedHeight && !force && !center) return;
        fittedHeight = height;
        var scale = GetScale(this);
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        var size = new SizeInt32(Math.Min(Scale(CompactWidth, scale), area.Width), Math.Min(Scale(height, scale), area.Height));
        AppWindow.Resize(size);
        var position = AppWindow.Position;
        var x = center ? area.X + (area.Width - size.Width) / 2 : Math.Clamp(position.X, area.X, area.X + area.Width - size.Width);
        var y = center ? area.Y + (area.Height - size.Height) / 2 : Math.Clamp(position.Y, area.Y, area.Y + area.Height - size.Height);
        if (position.X != x || position.Y != y) AppWindow.Move(new PointInt32(x, y));
    }

    private void ControllerChanged(object sender, PropertyChangedEventArgs args)
    {
        switch (args.PropertyName)
        {
            case nameof(DesktopController.Language):
                Shell.Language = Controller.Language;
                ServerLink.RefreshLocalization();
                RefreshVisibleState();
                break;
            case nameof(DesktopController.Origin):
                loginStartedHere = false;
                Address.Text = Controller.Origin ?? string.Empty;
                UpdateAddressError();
                RefreshVisibleState();
                break;
            case nameof(DesktopController.ServerError):
                UpdateAddressError();
                if (AddressError.Visibility == Visibility.Visible && ReadySettings == null)
                {
                    Address.Focus(FocusState.Programmatic);
                    Announce(AddressError);
                }
                break;
            case nameof(DesktopController.AccountName):
            case nameof(DesktopController.AccountHandle):
            case nameof(DesktopController.AccountMinecraftName):
            case nameof(DesktopController.AccountNameColors):
                RefreshAccountNames();
                break;
            case nameof(DesktopController.Status):
                if (loginPendingHere)
                {
                    StatusText.Text = Controller.Status;
                    Announce(StatusText);
                }
                else if (Controller.IsAuthenticated && Controller.HasProgress)
                {
                    OperationStatusText.Text = Controller.Status;
                    Announce(OperationStatusText);
                }
                RefreshPrimaryAction();
                break;
            case nameof(DesktopController.IsBusy):
            case nameof(DesktopController.HasProgress):
            case nameof(DesktopController.IsProgressIndeterminate):
            case nameof(DesktopController.ProgressPercent):
            case nameof(DesktopController.ProgressDetail):
            case nameof(DesktopController.ServerReady):
            case nameof(DesktopController.IsAuthenticated):
            case nameof(DesktopController.CanApplyOrigin):
            case nameof(DesktopController.HasPackUpdate):
            case nameof(DesktopController.HasMediaChatUpdate):
            case nameof(DesktopController.HasAppUpdate):
            case nameof(DesktopController.PrimaryAction):
            case nameof(DesktopController.IsLoaderMismatch):
            case nameof(DesktopController.PackFailure):
                RefreshVisibleState();
                break;
            case nameof(DesktopController.ConnectionStatus):
                RefreshConnectionState();
                Announce(ConnectionState);
                break;
            case nameof(DesktopController.IsGameRunning):
                RefreshGameRunning();
                RefreshPrimaryAction();
                Announce(GameRunningIndicator);
                break;
        }
    }

    private void RefreshAccountNames()
    {
        var colors = Controller.AccountNameColors;
        SetPlayerName(AccountNameText, Controller.AccountName, colors);
        SetPlayerName(AccountHandleText, Controller.AccountHandle, colors, brightness: 0.8);
        SetPlayerName(AccountMinecraftNameText, Controller.AccountMinecraftName, colors);
    }

    internal static void SetPlayerName(TextBlock target, string name, (uint color, int position)[] colors,
        string prefix = "", double brightness = 1)
    {
        target.Inlines.Clear();
        if (name.Length == 0 || colors.Length == 0 || new AccessibilitySettings().HighContrast)
        {
            target.Text = prefix + name;
            return;
        }

        if (prefix.Length != 0) target.Inlines.Add(new Run { Text = prefix });
        if (colors.Length == 1)
        {
            AddRun(name, colors[0].color, colors[0].color, 0);
            return;
        }

        var starts = StringInfo.ParseCombiningCharacters(name);
        var right = 1;
        for (var i = 0; i < starts.Length; i++)
        {
            var percent = i * 100.0 / Math.Max(1, starts.Length - 1);
            while (percent > colors[right].position) right++;
            var (from, start) = colors[right - 1];
            var (to, end) = colors[right];
            var next = i + 1 == starts.Length ? name.Length : starts[i + 1];
            AddRun(name[starts[i]..next], from, to, (percent - start) / (end - start));
        }

        void AddRun(string text, uint from, uint to, double ratio)
        {
            byte Channel(int shift)
            {
                var start = (int)(from >> shift & 255);
                var end = (int)(to >> shift & 255);
                return (byte)Math.Round((start + (end - start) * ratio) * brightness, MidpointRounding.AwayFromZero);
            }

            var color = Windows.UI.Color.FromArgb(255, Channel(16), Channel(8), Channel(0));
            target.Inlines.Add(new Run { Text = text, Foreground = new SolidColorBrush(color) });
        }
    }

    internal static void Announce(TextBlock status)
    {
        if (AutomationPeer.ListenerExists(AutomationEvents.LiveRegionChanged))
            FrameworkElementAutomationPeer.CreatePeerForElement(status)?.RaiseAutomationEvent(AutomationEvents.LiveRegionChanged);
    }

    private void RefreshVisibleState()
    {
        var signedIn = Controller.IsAuthenticated;
        if (signedIn) loginStartedHere = false;
        Onboarding.Visibility = signedIn ? Visibility.Collapsed : Visibility.Visible;
        AccountCard.Visibility = signedIn ? Visibility.Visible : Visibility.Collapsed;
        PrimaryPlayAction.Visibility = signedIn ? Visibility.Visible : Visibility.Collapsed;
        RefreshPrimaryAction();
        var showPackUpdate = signedIn && Controller.HasPackUpdate;
        var showMediaChatUpdate = signedIn && Controller.HasMediaChatUpdate;
        PackUpdateLink.Visibility = showPackUpdate ? Visibility.Visible : Visibility.Collapsed;
        MediaChatUpdateLink.Visibility = showMediaChatUpdate ? Visibility.Visible : Visibility.Collapsed;
        AppUpdateLink.Visibility = Controller.HasAppUpdate ? Visibility.Visible : Visibility.Collapsed;
        UpdateFeedback.Visibility = showPackUpdate || showMediaChatUpdate || Controller.HasAppUpdate
            ? Visibility.Visible : Visibility.Collapsed;
        SignIn.Visibility = MatchesVerifiedAddress ? Visibility.Visible : Visibility.Collapsed;
        SignInFeedback.Visibility = loginStartedHere ? Visibility.Visible : Visibility.Collapsed;
        var busy = loginPendingHere && Controller.IsBusy;
        LoginActivity.IsActive = busy;
        LoginActivity.Visibility = CancelOperation.Visibility = busy ? Visibility.Visible : Visibility.Collapsed;
        var showOperationProgress = signedIn && Controller.HasProgress;
        OperationFeedback.Visibility = showOperationProgress ? Visibility.Visible : Visibility.Collapsed;
        if (showOperationProgress)
        {
            OperationStatusText.Text = Controller.Status;
            OperationProgressBar.IsIndeterminate = Controller.IsProgressIndeterminate;
            if (!Controller.IsProgressIndeterminate) OperationProgressBar.Value = Controller.ProgressPercent;
            OperationProgressDetail.Text = Controller.ProgressDetail;
            OperationProgressDetail.Visibility = string.IsNullOrEmpty(Controller.ProgressDetail)
                ? Visibility.Collapsed : Visibility.Visible;
        }
        RefreshConnectionState();
        RefreshGameRunning();
        UpdateApply();
        FitStage();
    }

    private void RefreshGameRunning() =>
        GameRunningIndicator.Visibility = Controller.IsGameRunning ? Visibility.Visible : Visibility.Collapsed;

    private void RefreshPrimaryAction()
    {
        PrimaryPlayAction.IsEnabled = Controller.IsReady && !Controller.IsGameRunning;
        var detail = Controller.PackFailure;
        if (string.IsNullOrEmpty(detail) && Controller.IsLoaderMismatch) detail = Controller.LoaderNoticeTitle;
        PrimaryPlayDetail.Text = detail;
        ToolTipService.SetToolTip(PrimaryPlayDetail, detail);
        PrimaryPlayDetail.Visibility = Controller.IsAuthenticated && !string.IsNullOrEmpty(detail)
            ? Visibility.Visible : Visibility.Collapsed;
    }

    private async void ActivatePlayAction(object sender, RoutedEventArgs args)
    {
        switch (Controller.PrimaryCommand)
        {
            case DesktopController.PlayCommand.Play: await Controller.PlayAsync(); break;
            case DesktopController.PlayCommand.Repair: await Controller.InstallAsync(repairMissing: true); break;
            case DesktopController.PlayCommand.Resume:
            case DesktopController.PlayCommand.Install:
            case DesktopController.PlayCommand.Update: await Controller.InstallAsync(); break;
            case DesktopController.PlayCommand.SelectLauncher: ShowSettings("launcher"); break;
            case DesktopController.PlayCommand.SelectPack: ShowSettings("build"); break;
        }
    }

    private void RefreshConnectionState()
    {
        var verified = MatchesVerifiedAddress && Controller.CanApplyOrigin;
        VerifiedMark.Visibility = verified ? Visibility.Visible : Visibility.Collapsed;
        ConnectionState.Text = verified ? DesktopUiText.Translate("Сервер проверен", "Server verified") :
            Controller.CanApplyOrigin || string.IsNullOrEmpty(Controller.ConnectionStatus) ?
                DesktopUiText.Translate("Сервер не подключен", "Server not connected") : Controller.ConnectionStatus;
        var showServerLink = verified && AddressError.Visibility != Visibility.Visible;
        ConnectionStateColumn.Width = showServerLink ? GridLength.Auto : new GridLength(1, GridUnitType.Star);
        ServerLinkColumn.Width = showServerLink ? new GridLength(1, GridUnitType.Star) : new GridLength(0);
        ServerLink.Location = showServerLink ? Controller.Origin : string.Empty;
        ServerLink.Visibility = showServerLink ? Visibility.Visible : Visibility.Collapsed;
        ConnectionFeedback.Visibility = AddressError.Visibility == Visibility.Visible ? Visibility.Collapsed : Visibility.Visible;
    }

    private void UpdateAddressError()
    {
        AddressError.Text = Controller.ServerError;
        AddressError.Visibility = string.IsNullOrEmpty(Controller.ServerError) ? Visibility.Collapsed : Visibility.Visible;
        RefreshConnectionState();
    }

    private void UpdateApply() =>
        ApplyServer.IsEnabled = Controller.CanApplyOrigin && !string.IsNullOrWhiteSpace(Address.Text) && !MatchesVerifiedAddress;

    private void AddressChanged(object sender, TextChangedEventArgs args)
    {
        if (Controller == null) return;
        if (!loginPendingHere) loginStartedHere = false;
        AddressError.Visibility = Visibility.Collapsed;
        UpdateAddressTooltip();
        RefreshVisibleState();
    }

    private async void AddressKeyDown(object sender, KeyRoutedEventArgs args)
    {
        if (args.Key != VirtualKey.Enter) return;
        args.Handled = true;
        if (ApplyServer.IsEnabled) await Controller.ApplyOriginAsync(Address.Text);
    }

    private async void ApplyAddress(object sender, RoutedEventArgs args) => await Controller.ApplyOriginAsync(Address.Text);

    private async void Authenticate(object sender, RoutedEventArgs args)
    {
        if (!MatchesVerifiedAddress || !Controller.IsReady) return;
        loginStartedHere = loginPendingHere = true;
        RefreshVisibleState();
        try { await Controller.AuthenticateAsync(); }
        finally
        {
            loginPendingHere = false;
            RefreshVisibleState();
        }
    }

    private void Cancel(object sender, RoutedEventArgs args) => Controller.Cancel();
    private void OpenSettings(object sender, RoutedEventArgs args) => ShowSettings();
    private void OpenUpdateSettings(object sender, RoutedEventArgs args)
    {
        if (sender is HyperlinkButton { Tag: string section }) ShowSettings(section);
    }

    internal void ShowSettings(string updateSection = null)
    {
        if (settings != null)
        {
            settings.Restore();
            if (updateSection != null) settings.ShowUpdate(updateSection);
            return;
        }
        if (!Controller.IsReady) return;

        var current = new SettingsWindow(this);
        settings = current;
        current.Closed += (_, _) =>
        {
            if (settings != current) return;
            settings = null;
            Controller.SettingsOpen = false;
        };
        current.Root.Loaded += (_, _) => MarkSettingsOpen();
        current.Activate();
        if (updateSection != null) current.ShowUpdate(updateSection);
        MarkSettingsOpen();

        void MarkSettingsOpen()
        {
            if (ReadySettings == current && !Controller.SettingsOpen) Controller.SettingsOpen = true;
        }
    }
}
