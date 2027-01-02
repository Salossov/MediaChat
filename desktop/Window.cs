using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("MediaChat")]
[assembly: AssemblyProduct("MediaChat")]
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

namespace MediaChat;

internal static class Program
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [STAThread]
    private static void Main()
    {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        try
        {
            if (SelfUpdateApplier.TryHandleCommandLine(Environment.GetCommandLineArgs().Skip(1).ToArray())) return;
        }
        catch (Exception ex)
        {
            MessageBox.Show(ex.Message, "Обновление MediaChat", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        using var wake = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\MediaChat.Desktop.Show", out bool first);
        if (!first) { wake.Set(); return; }
        try
        {
            var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MediaChat", "Desktop");
            var environmentOrigin = Environment.GetEnvironmentVariable("MEDIA_CHAT_URL");
            var origin = environmentOrigin ?? Storage.PreferredOrigin(root);
            do
            {
                using var api = new Api(origin);
                using var window = new Window(api, new Storage(root, api.Origin));
                var handle = window.Handle;
                var listener = ThreadPool.RegisterWaitForSingleObject(wake, (_, _) =>
                {
                    try { window.BeginInvoke(new Action(window.Restore)); }
                    catch (InvalidOperationException) { }
                }, null, Timeout.Infinite, false);
                try { Application.Run(window); }
                finally { listener.Unregister(null); }
                origin = window.NextOrigin;
                if (origin != null && environmentOrigin != null)
                    Environment.SetEnvironmentVariable("MEDIA_CHAT_URL", origin, EnvironmentVariableTarget.Process);
            } while (origin != null);
        }
        catch (Exception ex) { MessageBox.Show(ex.Message, "MediaChat", MessageBoxButtons.OK, MessageBoxIcon.Error); }
    }
}

internal sealed class Window : Form
{
    internal const int RegularUpdateIntervalMs = 30 * 60 * 1000;
    internal const int DeferredRetryIntervalMs = 5 * 60 * 1000;
    private readonly Api api;
    private readonly Storage storage;
    private readonly Broker broker;
    private readonly SelfUpdateManager selfUpdater;
    private readonly bool ownsSelfUpdater;
    private readonly Func<string, string, bool> launchHelper;
    private readonly Func<ProcessStartInfo, bool> launchGame;
    private readonly Func<string, string, bool> confirmAction;
    private readonly DesktopMetricsTracker metricsTracker = new();
    private readonly MetricsClient metricsClient;
    private readonly bool ownsMetricsClient;
    private int metricsGeneration;
    private readonly Func<string, string> gameCheck;
    private readonly Installer installer;
    private readonly NotifyIcon tray;
    private readonly ToolStripMenuItem appUpdateMenuItem;
    private readonly CancellationTokenSource lifetime = new();
    private readonly System.Windows.Forms.Timer updates = new() { Interval = RegularUpdateIntervalMs };
    private readonly TextBox serverAddress = new() { Dock = DockStyle.Fill, AccessibleName = "Сервер MediaChat", MaxLength = 2048 };
    private readonly Button applyServer = ActionButton("Применить");
    private readonly Button gear = ActionButton("⚙");
    private readonly Label serverStatus = Caption("");
    private readonly Label account = Caption("Вход не выполнен");
    private readonly AvatarBadge avatar = new();
    private readonly Label appVersion = Caption("");
    private readonly Label metricsStatus = Caption("");
    private readonly Label status = Caption("");
    private readonly Button login = ActionButton("Войти в аккаунт");
    private readonly Button play = ActionButton("Играть", true);
    private readonly Button search = ActionButton("Найти сборки");
    private readonly Button browse = ActionButton("Выбрать папку");
    private readonly Button install = ActionButton("Установить или обновить");
    private readonly Button diagnostic = ActionButton("Диагностика");
    private readonly Button cancel = ActionButton("Отменить");
    private readonly Button appUpdate = ActionButton("Проверить обновления приложения");
    private readonly CheckBox automatic = new() { AutoSize = true, Text = "Обновлять моды каждые 30 минут", Margin = new Padding(3, 7, 0, 4) };
    private readonly ComboBox profiles = new() { Dock = DockStyle.Fill, DropDownStyle = ComboBoxStyle.DropDownList, DropDownWidth = 630, AccessibleName = "Сборка Minecraft" };
    private readonly TextBox path = new() { BorderStyle = BorderStyle.None, ReadOnly = true, BackColor = Surface, ForeColor = Muted, Dock = DockStyle.Fill, TabStop = false, AccessibleName = "Папка сборки" };
    private readonly Form settings;
    private readonly CheckBox automaticApp = new() { AutoSize = true, Text = "Автоматически устанавливать обновления" };
    private readonly TextBox launcherPath = new() { ReadOnly = true, Dock = DockStyle.Fill, AccessibleName = "Путь к лаунчеру" };
    private readonly Button clearLauncher = ActionButton("Сбросить");
    private readonly Label settingsStatus = Caption("");
    private DesktopPreferences preferences;
    private Session session;
    private CancellationTokenSource active;
    private bool exiting;
    private bool updateDeferred;
    private bool deferredNotified;
    private bool selectedManaged;
    private int accountGeneration;
    private int brokerGeneration;
    private BrokerConfig brokerConfig;
    private string selected => (profiles.SelectedItem as Profile)?.Folder;
    private bool same => session?.Folder != null && string.Equals(selected, session.Folder, StringComparison.OrdinalIgnoreCase);
    internal string TrayStatus => tray.Text;
    internal int UpdateIntervalMs => updates.Interval;
    internal bool IsUpdateDeferred => updateDeferred;
    internal SelfUpdateStatus? LastSelfUpdateStatus { get; private set; }
    internal ComboBox ProfileBox => profiles;
    internal Label StatusLabel => status;
    internal Label AppVersionLabel => appVersion;
    internal Label MetricsStatusLabel => metricsStatus;
    internal Button AppUpdateButton => appUpdate;
    internal string NextOrigin { get; private set; }

    internal Window(Api api, Storage storage, Func<string, string> gameCheck = null,
        SelfUpdateManager selfUpdater = null, Func<string, string, bool> launchHelper = null,
        Func<string, string, bool> confirmAction = null, MetricsClient metricsClient = null)
    {
        this.api = api;
        this.storage = storage;
        try { preferences = storage.LoadPreferences(); }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is CryptographicException || ex is SerializationException)
        { preferences = new DesktopPreferences(); }
        this.metricsClient = metricsClient ?? new MetricsClient(api.Origin);
        ownsMetricsClient = metricsClient == null;
        this.selfUpdater = selfUpdater ?? SelfUpdateManager.ForLauncher(
            api.Origin,
            storage.UpdaterRoot,
            typeof(Window).Assembly.GetName().Version);
        ownsSelfUpdater = selfUpdater == null;
        launchGame = launchHelper == null ? StartProcess : start => launchHelper(start.FileName, start.Arguments);
        this.launchHelper = launchHelper ?? ((exe, args) => StartProcess(new ProcessStartInfo(exe, args) { UseShellExecute = false }));
        this.confirmAction = confirmAction;
        broker = new Broker((server, nonce, ct) =>
        {
            var current = session;
            if (current == null || lifetime.IsCancellationRequested) throw new InvalidOperationException("Войдите в MediaChat в приложении.");
            return api.BrokerCode(current.Token, server, nonce, ct);
        });
        this.gameCheck = gameCheck ?? GameProcess.Check;
        installer = new Installer(storage, api, this.gameCheck);
        Text = "MediaChat";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Font = BodyFont;
        BackColor = Surface;
        ForeColor = Ink;
        AutoScaleMode = AutoScaleMode.Dpi;
        AutoScaleDimensions = new SizeF(96, 96);
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(492, 440);
        MinimumSize = new Size(462, 430);
        AutoScroll = true;
        MaximizeBox = false;

        var menu = new ContextMenuStrip();
        menu.Items.Add("Открыть MediaChat", null, (_, _) => Restore());
        menu.Items.Add("Обновить сборку", null, (_, _) => { Restore(); if (install.Enabled) install.PerformClick(); });
        appUpdateMenuItem = new ToolStripMenuItem("Обновить приложение", null, (_, _) =>
        {
            Restore();
            if (appUpdate.Enabled) Run("Проверяем обновление приложения...", ct => CheckSelfUpdateAsync(false, ct));
        });
        menu.Items.Add(appUpdateMenuItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Завершить работу", null, (_, _) => Exit());
        tray = new NotifyIcon { Text = Text, Icon = Icon, ContextMenuStrip = menu };
        tray.DoubleClick += (_, _) => Restore();

        var layout = Stack(new Padding(20, 12, 20, 16));
        gear.Font = TitleFont;
        gear.AccessibleName = "Настройки";
        var header = Columns(Caption("MediaChat", 20), gear);
        header.TabStop = false;
        layout.Controls.Add(header);
        layout.Controls.Add(Caption("Сервер MediaChat"));
        serverAddress.Text = api.Origin;
        serverAddress.Anchor = AnchorStyles.Left | AnchorStyles.Right;
        layout.Controls.Add(Columns(serverAddress, applyServer));
        serverStatus.ForeColor = Error;
        serverStatus.Visible = false;
        layout.Controls.Add(serverStatus);

        account.AutoSize = false;
        account.Dock = DockStyle.Fill;
        account.AutoEllipsis = true;
        account.TextAlign = ContentAlignment.MiddleLeft;
        account.Margin = new Padding(8, 0, 4, 0);
        var identity = Columns(account, login);
        identity.ColumnCount = 3;
        identity.ColumnStyles.Insert(0, new ColumnStyle(SizeType.AutoSize));
        identity.SetCellPosition(login, new TableLayoutPanelCellPosition(2, 0));
        identity.SetCellPosition(account, new TableLayoutPanelCellPosition(1, 0));
        identity.Controls.Add(avatar, 0, 0);
        identity.BackColor = Card;
        identity.Padding = new Padding(8, 7, 6, 7);
        identity.Margin = new Padding(3, 10, 3, 7);
        layout.Controls.Add(identity);

        layout.Controls.Add(Caption("Сборка Minecraft", 13));
        layout.Controls.Add(profiles);
        layout.Controls.Add(path);
        layout.Controls.Add(Row(play, search, browse));
        layout.Controls.Add(automatic);
        layout.Controls.Add(Row(install, diagnostic, cancel));
        status.ForeColor = Muted;
        layout.Controls.Add(status);
        Controls.Add(layout);
        SizeChanged += (_, _) =>
        {
            status.MaximumSize = new Size(Math.Max(100, ClientSize.Width - layout.Padding.Horizontal - 24), 0);
            serverStatus.MaximumSize = status.MaximumSize;
        };
        status.MaximumSize = new Size(ClientSize.Width - layout.Padding.Horizontal - 24, 0);
        serverStatus.MaximumSize = status.MaximumSize;
        settings = CreateSettings();

        gear.Click += (_, _) => ShowSettings();
        applyServer.Click += (_, _) => ApplyServerAddress();
        serverAddress.TextChanged += (_, _) => { serverStatus.Visible = false; applyServer.Enabled = !exiting && serverAddress.Text != api.Origin; };
        serverAddress.KeyDown += (_, e) =>
        {
            if (e.KeyCode != Keys.Enter) return;
            e.SuppressKeyPress = true;
            if (applyServer.Enabled) ApplyServerAddress();
        };
        applyServer.Enabled = false;
        login.Click += (_, _) => Run(session == null ? "Открываем браузер..." : "Выходим...", Authenticate);
        play.Click += (_, _) => Run("Открываем лаунчер...", Play);
        search.Click += (_, _) => Run("Ищем стандартные сборки...", Discover);
        browse.Click += (_, _) => Run("Выберите папку игры.", Browse);
        profiles.SelectedIndexChanged += (_, _) => { RefreshManagedFlag(); RefreshActions(); _ = LoadBrokerConfig(); _ = RefreshMetricsConfigAsync(); };
        automatic.Click += (_, _) => Toggle();
        install.Click += (_, _) => Run("Получаем список модов...", ct => UpdatePack(false, ct));
        diagnostic.Click += (_, _) => Run("Ожидаем согласия на сбор данных.", Diagnose);
        cancel.Click += (_, _) => active?.Cancel();
        updates.Tick += async (_, _) =>
        {
            if (active != null || settings.Visible || exiting) return;
            if (!updateDeferred && automaticApp.Checked && this.selfUpdater.HasTrustedKeys)
                await RunAsync("Проверяем обновление приложения...", ct => CheckSelfUpdateAsync(true, ct), true);
            if (session?.Automatic == true && session.Folder != null)
                Run("Проверяем обновления...", ct => UpdatePack(true, ct), true);
        };
        RefreshAppVersionLabel();
        RefreshMetricsStatus();
        RefreshActions();
        Shown += async (_, _) =>
        {
            tray.Visible = true;
            await RunAsync("Проверяем сеанс...", Initialize);
            if (!IsDisposed && !exiting && !settings.Visible && automaticApp.Checked && this.selfUpdater.HasTrustedKeys)
                await RunAsync("Проверяем обновление приложения...", ct => CheckSelfUpdateAsync(true, ct), true);
        };
        Resize += (_, _) => { if (WindowState == FormWindowState.Minimized) Hide(); };
        FormClosing += (_, e) =>
        {
            if (e.CloseReason != CloseReason.UserClosing || exiting) return;
            e.Cancel = true;
            Hide();
        };
        var resourcesDisposed = false;
        Disposed += (_, _) =>
        {
            if (resourcesDisposed) return;
            resourcesDisposed = true;
            lifetime.Cancel();
            broker.Dispose();
            if (ownsSelfUpdater) this.selfUpdater.Dispose();
            if (ownsMetricsClient) this.metricsClient.Dispose();
            lifetime.Dispose();
            updates.Dispose();
            settings.Dispose();
            tray.Visible = false;
            tray.Dispose();
            menu.Dispose();
        };
    }

    private static readonly Color Surface = SystemInformation.HighContrast ? SystemColors.Window : Color.FromArgb(247, 247, 249);
    private static readonly Color Card = SystemInformation.HighContrast ? SystemColors.Control : Color.White;
    private static readonly Color Ink = SystemInformation.HighContrast ? SystemColors.WindowText : Color.FromArgb(30, 30, 34);
    private static readonly Color Muted = SystemInformation.HighContrast ? SystemColors.WindowText : Color.FromArgb(89, 90, 101);
    private static readonly Color Accent = SystemInformation.HighContrast ? SystemColors.Highlight : Color.FromArgb(50, 81, 210);
    private static readonly Color Error = SystemInformation.HighContrast ? SystemColors.WindowText : Color.FromArgb(168, 36, 44);
    private static readonly Font BodyFont = UiFont(10, FontStyle.Regular);
    private static readonly Font SectionFont = UiFont(13, FontStyle.Bold);
    private static readonly Font TitleFont = UiFont(20, FontStyle.Bold);

    private static Font UiFont(float size, FontStyle style)
    {
        var font = new Font("Segoe UI Variable", size, style);
        if (font.Name.StartsWith("Segoe UI Variable", StringComparison.OrdinalIgnoreCase)) return font;
        font.Dispose();
        return new Font("Segoe UI", size, style);
    }

    private static bool StartProcess(ProcessStartInfo start)
    {
        using var process = Process.Start(start);
        return process != null;
    }

    private static Label Caption(string text, int size = 10) => new()
    {
        AutoSize = true, Text = text, UseMnemonic = false, Margin = new Padding(3, 7, 3, 4),
        Font = size >= 20 ? TitleFont : size >= 13 ? SectionFont : BodyFont
    };

    private static Button ActionButton(string text, bool main = false)
    {
        var b = new Button
        {
            Text = text, AutoSize = true, Padding = new Padding(9, 3, 9, 3), MinimumSize = new Size(0, 32),
            Cursor = Cursors.Hand, FlatStyle = FlatStyle.Flat, BackColor = main ? Accent : Card,
            ForeColor = main ? SystemColors.HighlightText : Ink
        };
        b.FlatAppearance.BorderColor = main ? Accent : SystemInformation.HighContrast ? SystemColors.WindowText : Color.FromArgb(214, 215, 223);
        return b;
    }

    private static TableLayoutPanel Stack(Padding padding)
    {
        var panel = new TableLayoutPanel
        {
            Dock = DockStyle.Top, ColumnCount = 1, AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink, Padding = padding, TabStop = false
        };
        panel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        return panel;
    }

    private static TableLayoutPanel Columns(Control fill, Control end)
    {
        var panel = new TableLayoutPanel
        {
            AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, ColumnCount = 2,
            Dock = DockStyle.Fill, Margin = Padding.Empty, TabStop = false
        };
        panel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        panel.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        panel.Controls.Add(fill, 0, 0);
        panel.Controls.Add(end, 1, 0);
        return panel;
    }

    private static FlowLayoutPanel Row(params Control[] controls)
    {
        var row = new FlowLayoutPanel { AutoSize = true, WrapContents = true, Dock = DockStyle.Fill, Margin = new Padding(0, 2, 0, 3), TabStop = false };
        row.Controls.AddRange(controls);
        return row;
    }

    private Form CreateSettings()
    {
        var form = new Form
        {
            Text = "Настройки MediaChat", Font = Font, ForeColor = Ink, BackColor = Surface,
            StartPosition = FormStartPosition.CenterParent, FormBorderStyle = FormBorderStyle.FixedDialog,
            AutoScaleMode = AutoScaleMode.Dpi, AutoScaleDimensions = new SizeF(96, 96), AutoScroll = true,
            ShowInTaskbar = false, MinimizeBox = false, MaximizeBox = false, ClientSize = new Size(455, 364)
        };
        var area = Stack(new Padding(16, 10, 16, 14));
        appVersion.ForeColor = metricsStatus.ForeColor = Muted;
        settingsStatus.ForeColor = Error;
        var choose = ActionButton("Выбрать EXE...");
        var close = ActionButton("Закрыть");
        close.DialogResult = DialogResult.Cancel;
        form.CancelButton = close;
        appUpdate.DialogResult = DialogResult.OK;
        area.Controls.Add(Caption("Обновления приложения", 13));
        area.Controls.Add(appVersion);
        area.Controls.Add(automaticApp);
        area.Controls.Add(Row(appUpdate));
        area.Controls.Add(Caption("Лаунчер Minecraft", 13));
        area.Controls.Add(launcherPath);
        area.Controls.Add(Row(choose, clearLauncher));
        area.Controls.Add(metricsStatus);
        area.Controls.Add(settingsStatus);
        area.Controls.Add(Row(close));
        form.Controls.Add(area);
        void SizeLabels()
        {
            var size = new Size(Math.Max(100, form.ClientSize.Width - area.Padding.Horizontal - 24), 0);
            appVersion.MaximumSize = metricsStatus.MaximumSize = settingsStatus.MaximumSize = size;
        }
        SizeLabels();
        form.SizeChanged += (_, _) => SizeLabels();
        automaticApp.Click += (_, _) =>
        {
            var enabled = automaticApp.Checked;
            if (enabled && !Confirm("Автообновление MediaChat",
                "MediaChat будет проверять обновления при запуске и каждые 30 минут. Подписанные обновления будут устанавливаться автоматически с перезапуском приложения. Включить?", form))
            {
                RefreshSettings();
                return;
            }
            SavePreferences(new DesktopPreferences { LauncherExe = preferences.LauncherExe, AutomaticAppUpdates = enabled });
        };
        choose.Click += (_, _) =>
        {
            using var dialog = new OpenFileDialog
            {
                Title = "Выберите EXE лаунчера Minecraft", Filter = "Программы (*.exe)|*.exe",
                CheckFileExists = true, RestoreDirectory = true, FileName = preferences.LauncherExe ?? ""
            };
            if (dialog.ShowDialog(form) != DialogResult.OK) return;
            try
            {
                var exe = Profiles.ValidateLauncher(dialog.FileName);
                SavePreferences(new DesktopPreferences { LauncherExe = exe, AutomaticAppUpdates = preferences.AutomaticAppUpdates });
            }
            catch (Exception ex) { settingsStatus.Text = ex.Message; }
        };
        clearLauncher.Click += (_, _) => SavePreferences(new DesktopPreferences { AutomaticAppUpdates = preferences.AutomaticAppUpdates });
        RefreshSettings();
        return form;
    }

    private void RefreshSettings()
    {
        automaticApp.Checked = preferences.AutomaticAppUpdates;
        automaticApp.Enabled = selfUpdater.HasTrustedKeys;
        launcherPath.Text = preferences.LauncherExe ?? "Определяется по сборке";
        clearLauncher.Enabled = !string.IsNullOrEmpty(preferences.LauncherExe);
    }

    private void SavePreferences(DesktopPreferences next)
    {
        try
        {
            storage.RememberPreferences(next);
            preferences = next;
            settingsStatus.Text = "";
        }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is CryptographicException)
        { settingsStatus.Text = "Не удалось сохранить настройки. " + ex.Message; }
        RefreshSettings();
        RefreshActions();
        RefreshAppVersionLabel();
    }

    private async void ShowSettings()
    {
        var previousLauncher = preferences.LauncherExe;
        settingsStatus.Text = "";
        var result = settings.ShowDialog(this);
        if (result == DialogResult.OK)
            await RunAsync("Проверяем обновление приложения...", ct => CheckSelfUpdateAsync(false, ct));
        if (!IsDisposed && !exiting && !string.Equals(previousLauncher, preferences.LauncherExe, StringComparison.OrdinalIgnoreCase))
            Run("Ищем сборки...", Discover);
    }

    private void ApplyServerAddress()
    {
        if (exiting) return;
        try
        {
            var next = Api.NormalizeOrigin(serverAddress.Text);
            storage.RememberOrigin(next);
            serverAddress.Text = next;
            if (string.Equals(next, api.Origin, StringComparison.OrdinalIgnoreCase)) return;
            NextOrigin = next;
            status.Text = "Переключаем сервер...";
            Exit();
        }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is InvalidDataException)
        {
            serverStatus.Text = ex.Message;
            serverStatus.Visible = true;
            serverAddress.Focus();
        }
    }

    private sealed class AvatarBadge : Control
    {
        private Bitmap face;
        private string initials = "?";

        internal AvatarBadge()
        {
            Size = new Size(36, 36);
            Margin = new Padding(1, 0, 0, 0);
            Anchor = AnchorStyles.Left;
            TabStop = false;
            AccessibleName = "Аватар";
            AccessibleRole = AccessibleRole.Graphic;
            SetStyle(ControlStyles.OptimizedDoubleBuffer, true);
        }

        internal void Set(string name, Bitmap bitmap = null)
        {
            face?.Dispose();
            face = bitmap;
            initials = string.IsNullOrWhiteSpace(name) ? "?" : string.Concat(name.Split((char[])null, StringSplitOptions.RemoveEmptyEntries)
                .Take(2).Select(word => System.Globalization.StringInfo.GetNextTextElement(word).ToUpperInvariant()));
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var bounds = ClientRectangle;
            var graphics = e.Graphics;
            graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using var fill = new SolidBrush(Accent);
            graphics.FillEllipse(fill, bounds);
            if (face == null)
            {
                TextRenderer.DrawText(graphics, initials, SectionFont, bounds, SystemColors.HighlightText,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
                return;
            }
            using var circle = new GraphicsPath();
            circle.AddEllipse(bounds);
            graphics.SetClip(circle);
            graphics.InterpolationMode = InterpolationMode.NearestNeighbor;
            graphics.PixelOffsetMode = PixelOffsetMode.Half;
            graphics.DrawImage(face, bounds);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) { face?.Dispose(); face = null; }
            base.Dispose(disposing);
        }
    }

    internal static string FormatTrayText(string text)
    {
        const int max = 63;
        if (string.IsNullOrWhiteSpace(text)) return "MediaChat";
        var clean = text.Replace('\r', ' ').Replace('\n', ' ').Trim();
        return clean.Length <= max ? clean : clean.Substring(0, max - 3) + "...";
    }

    private void SetTrayStatus(string detail) =>
        tray.Text = FormatTrayText(string.IsNullOrWhiteSpace(detail) ? Text : Text + ": " + detail);

    internal void Restore()
    {
        if (exiting) return;
        Show();
        WindowState = FormWindowState.Normal;
        Activate();
    }

    private void Exit()
    {
        if (exiting) return;
        exiting = true;
        lifetime.Cancel();
        if (active == null) Close();
        else RefreshActions();
    }

    private void RefreshAppVersionLabel(string notice = null)
    {
        var ver = typeof(Window).Assembly.GetName().Version?.ToString() ?? "0.3.0.0";
        var mode = selfUpdater.HasTrustedKeys
            ? "подписанные обновления включены" + (preferences.AutomaticAppUpdates ? ", установка автоматическая" : "")
            : "автообновление отключено (нет доверенного ключа)";
        appVersion.Text = string.IsNullOrWhiteSpace(notice)
            ? $"Версия приложения: {ver} ({mode})."
            : $"Версия приложения: {ver} ({mode}). {notice}";
    }

    private void RefreshManagedFlag()
    {
        if (session == null || string.IsNullOrWhiteSpace(selected)) { selectedManaged = false; return; }
        if (same) { selectedManaged = true; return; }
        try { selectedManaged = Directory.Exists(storage.Root) && storage.Managed(selected).Count > 0; }
        catch { selectedManaged = false; }
    }

    private void RefreshMetricsStatus()
    {
        metricsTracker.Refresh(selected, session != null, selectedManaged);
        metricsStatus.Text = "Метрики управляемой сборки: " + metricsTracker.StatusSummary;
    }

    internal async Task RefreshMetricsConfigAsync()
    {
        var currentSession = session;
        var currentFolder = selected;
        var managed = selectedManaged;
        var gen = ++metricsGeneration;
        if (currentSession == null || !managed || string.IsNullOrWhiteSpace(currentFolder) || exiting)
        {
            RefreshMetricsStatus();
            return;
        }
        try
        {
            await metricsTracker.RefreshConfigAsync(currentFolder, true, true, metricsClient, currentSession.Token, lifetime.Token).ConfigureAwait(false);
        }
        catch { return; }
        if (exiting || IsDisposed || gen != metricsGeneration) return;
        Action apply = () =>
        {
            if (exiting || IsDisposed || gen != metricsGeneration) return;
            metricsStatus.Text = "Метрики управляемой сборки: " + metricsTracker.StatusSummary;
        };
        if (InvokeRequired)
        {
            try { BeginInvoke(apply); }
            catch (InvalidOperationException) { }
        }
        else apply();
    }

    private void RefreshActions()
    {
        var ready = active == null && !exiting;
        login.Text = session == null ? "Войти в аккаунт" : "Выйти из аккаунта";
        login.Enabled = search.Enabled = browse.Enabled = profiles.Enabled = gear.Enabled = ready;
        play.Enabled = ready && (selected != null || !string.IsNullOrEmpty(preferences.LauncherExe));
        serverAddress.Enabled = !exiting;
        applyServer.Enabled = !exiting && serverAddress.Text != api.Origin;
        install.Enabled = ready && selected != null && session != null;
        diagnostic.Enabled = ready;
        appUpdate.Enabled = ready;
        appUpdateMenuItem.Enabled = ready;
        automatic.Enabled = ready && (same || session?.Automatic == true);
        automatic.Checked = session?.Automatic == true;
        automatic.Text = automatic.Checked && !same ? "Обновлять моды в сохраненной сборке" : "Обновлять моды каждые 30 минут";
        updates.Enabled = !exiting && ((session?.Automatic == true && session.Folder != null) ||
            (preferences.AutomaticAppUpdates && selfUpdater.HasTrustedKeys));
        cancel.Visible = active != null && !exiting;
        path.Text = selected ?? "";
        RefreshMetricsStatus();
    }

    private async void Run(string progress, Func<CancellationToken, Task<string>> action, bool background = false) =>
        await RunAsync(progress, action, background);

    internal async Task RunAsync(string progress, Func<CancellationToken, Task<string>> action, bool background = false)
    {
        if (active != null || exiting) return;
        active = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        status.Text = progress;
        if (background) SetTrayStatus("проверка обновлений...");
        RefreshActions();
        try
        {
            var message = await action(active.Token);
            if (IsDisposed || NextOrigin != null) return;
            status.Text = message;
            if (background)
            {
                updateDeferred = false;
                deferredNotified = false;
                updates.Interval = RegularUpdateIntervalMs;
                SetTrayStatus(message);
                if (tray.Visible && !Visible && !exiting && message != null &&
                    (message.Contains("Обновлено файлов:") || message.Contains("Подготовлено обновление приложения")))
                    tray.ShowBalloonTip(5000, Text, message, ToolTipIcon.Info);
            }
        }
        catch (GameRunningException ex)
        {
            if (IsDisposed || NextOrigin != null) return;
            status.Text = ex.Message;
            updateDeferred = true;
            if (background) updates.Interval = DeferredRetryIntervalMs;
            SetTrayStatus("обновление отложено (закройте игру)");
            if (tray.Visible && background && !Visible && !exiting && !deferredNotified)
            {
                deferredNotified = true;
                tray.ShowBalloonTip(5000, Text, ex.Message, ToolTipIcon.Info);
            }
        }
        catch (Exception ex)
        {
            if (IsDisposed || NextOrigin != null) return;
            if (ex is ApiError error && error.Status == HttpStatusCode.Unauthorized)
            {
                session = null;
                SetAccount(null);
                try { storage.Forget(); } catch { }
            }
            status.Text = active.IsCancellationRequested ? "Операция отменена." :
                ex is OperationCanceledException ? "Сервер не ответил вовремя." : ex.Message;
            if (background)
            {
                SetTrayStatus("ошибка обновления");
                if (tray.Visible && !Visible && !exiting && !string.IsNullOrWhiteSpace(status.Text))
                    tray.ShowBalloonTip(5000, Text, status.Text, ToolTipIcon.Warning);
            }
        }
        finally
        {
            active.Dispose();
            active = null;
            if (!IsDisposed)
            {
                if (exiting) Close();
                else RefreshActions();
            }
        }
    }

    internal async Task<string> Initialize(CancellationToken ct)
    {
        selfUpdater.CleanupOldHelpers();
        var updateState = selfUpdater.LoadState();
        if (updateState?.lastStatus == "rolled_back")
            RefreshAppVersionLabel("Предыдущее обновление было отменено (выполнен откат).");
        else
            RefreshAppVersionLabel();
        try { session = storage.Load(); }
        catch (Exception ex) when (ex is CryptographicException || ex is IOException || ex is FormatException || ex is ArgumentException || ex is SerializationException)
        {
            session = null;
            SetAccount(null);
            RefreshManagedFlag();
            RefreshMetricsStatus();
            return "Сохраненный сеанс поврежден или недоступен. Войдите заново.";
        }
        if (session == null)
        {
            RefreshManagedFlag();
            RefreshMetricsStatus();
            return "Для установки модов войдите в аккаунт MediaChat.";
        }
        account.Text = "Сохраненный сеанс";
        var info = await api.Me(session.Token, ct);
        ct.ThrowIfCancellationRequested();
        SetAccount(info);
        if (session.Folder != null)
        {
            try { profiles.SelectedIndex = profiles.Items.Add(new Profile("Сохраненная сборка", session.Folder)); }
            catch (IOException)
            {
                var saveError = DisableAutomatic();
                RefreshManagedFlag();
                RefreshMetricsStatus();
                return saveError == null ? "Папка сборки недоступна. Автообновление выключено." :
                    "Папка сборки недоступна. " + saveError;
            }
        }
        RefreshManagedFlag();
        RefreshMetricsStatus();
        _ = RefreshMetricsConfigAsync();
        SetTrayStatus(session.Automatic ? "автообновление включено" : null);
        return session.Automatic ? "Периодическое обновление включено." : "Обновление только по вашей команде.";
    }

    internal async Task<string> CheckSelfUpdateAsync(bool background, CancellationToken ct)
    {
        if (!selfUpdater.HasTrustedKeys)
        {
            LastSelfUpdateStatus = SelfUpdateStatus.Disabled;
            RefreshAppVersionLabel();
            return "Доверенный ключ обновлений не настроен. Автообновление приложения отключено.";
        }
        var result = await selfUpdater.CheckAndStageAsync(Application.ExecutablePath, ct);
        LastSelfUpdateStatus = result.Status;
        if (result.Status != SelfUpdateStatus.Staged || result.PlanPath == null)
            return result.Message;

        var targetVersion = result.Envelope?.metadata?.version ?? "новая";
        if (background && !preferences.AutomaticAppUpdates)
        {
            RefreshAppVersionLabel($"Доступна версия {targetVersion}.");
            return $"Подготовлено обновление приложения до версии {targetVersion}. Нажмите «Обновить приложение» для установки.";
        }

        var notes = result.Envelope?.metadata?.notes;
        var notesBlock = string.IsNullOrWhiteSpace(notes)
            ? ""
            : "\n\nИзменения:\n" + (notes.Length <= 500 ? notes : notes.Substring(0, 500) + "...");
        if (!background && !Confirm("Обновление приложения",
            $"Подготовлена подписанная версия MediaChat {targetVersion}.{notesBlock}\n\n" +
            "Приложение закроется, заменит исполняемый файл с проверкой подписи и запустится снова. Продолжить?"))
        {
            RefreshAppVersionLabel($"Доступна версия {targetVersion}.");
            return "Установка обновления приложения отменена. Подготовленный файл сохранен.";
        }

        ct.ThrowIfCancellationRequested();
        var helper = selfUpdater.PrepareHelperCopy(Application.ExecutablePath);
        if (!launchHelper(helper, $"{SelfUpdateApplier.ApplyArg} \"{result.PlanPath}\""))
            return "Не удалось запустить помощник обновления. Текущая версия не изменена.";

        exiting = true;
        lifetime.Cancel();
        if (active == null) Close();
        return $"Устанавливаем обновление приложения до версии {targetVersion}...";
    }

    private async Task<string> Authenticate(CancellationToken ct)
    {
        if (session == null)
        {
            var result = await api.SignIn((url, code) =>
            {
                status.Text = "Подтвердите вход в браузере. Код " + code;
                StartProcess(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true });
            }, ct);
            ct.ThrowIfCancellationRequested();
            var signed = new Session { Token = result.token };
            storage.Remember(signed);
            session = signed;
            SetAccount(result.user);
            if (!string.IsNullOrWhiteSpace(selected))
            {
                RefreshManagedFlag();
                _ = LoadBrokerConfig();
                _ = RefreshMetricsConfigAsync();
            }
            return "Вход выполнен. Выберите сборку Minecraft.";
        }
        var token = session.Token;
        if (brokerConfig?.trustedServers?.Length > 0)
        {
            try { await api.RevokeBroker(token, ct); }
            catch (Exception ex) { return "Не удалось отозвать игровые сеансы. Выход не выполнен: " + ex.Message; }
        }
        broker.Remove(session.Folder);
        storage.Forget();
        session = null;
        selectedManaged = false;
        updateDeferred = false;
        deferredNotified = false;
        updates.Interval = RegularUpdateIntervalMs;
        SetTrayStatus(null);
        SetAccount(null);
        try { await api.Logout(token, ct); }
        catch (ApiError ex) when (ex.Status == HttpStatusCode.Unauthorized) { }
        catch (Exception) { return "Локальный сеанс удален. Сервер не подтвердил выход. Отзовите сеанс на сайте."; }
        return "Вы вышли из аккаунта. Обновления остановлены.";
    }

    private void SetAccount(Account current)
    {
        var generation = ++accountGeneration;
        account.Text = current == null ? "Вход не выполнен" :
            string.IsNullOrWhiteSpace(current.name) ? "Аккаунт MediaChat" : current.name;
        avatar.Set(current?.name);
        if (current?.look?.skin != null && session != null)
            _ = LoadAvatar(current, session.Token, generation);
    }

    private async Task LoadAvatar(Account current, string token, int generation)
    {
        try
        {
            var png = await api.Skin(current, token, lifetime.Token);
            if (png == null || exiting || IsDisposed || generation != accountGeneration) return;
            using var stream = new MemoryStream(png, false);
            using var skin = Image.FromStream(stream, false, true);
            var face = new Bitmap(8, 8);
            try
            {
                using var graphics = Graphics.FromImage(face);
                var target = new Rectangle(0, 0, 8, 8);
                graphics.DrawImage(skin, target, 8, 8, 8, 8, GraphicsUnit.Pixel);
                graphics.DrawImage(skin, target, 40, 8, 8, 8, GraphicsUnit.Pixel);
                avatar.Set(current.name, face);
            }
            catch { face.Dispose(); throw; }
        }
        catch (Exception) { }
    }

    private void ConfigureBroker(string folder, BrokerConfig config)
    {
        if (string.IsNullOrWhiteSpace(config.api) || string.IsNullOrWhiteSpace(config.networkId) ||
            !string.Equals(Api.NormalizeOrigin(config.api), api.Origin, StringComparison.OrdinalIgnoreCase)) return;
        var configPath = Path.Combine(folder, "config", Broker.ConfigName);
        var current = Paths.Exists(configPath) && new FileInfo(configPath).Length <= 65536 &&
            string.Equals(Json.Decode<BrokerConfig>(File.ReadAllBytes(configPath)).api, api.Origin, StringComparison.OrdinalIgnoreCase) &&
            broker.IsConfigured(folder, config.networkId);
        if (!current && !Confirm("Доверенная сборка", "Разрешить выбранному экземпляру Minecraft использовать единый вход MediaChat и адреса этой сети?\n\n" + folder)) return;
        if (exiting) return;
        try { broker.Configure(folder, api.Origin, config.networkId, config.trustedServers); }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is ArgumentException)
        { status.Text = "Не удалось передать настройки доверенной сети в выбранную сборку: " + ex.Message; }
    }

    private async Task LoadBrokerConfig()
    {
        var currentSession = session;
        var folder = selected;
        var generation = ++brokerGeneration;
        if (currentSession == null || string.IsNullOrWhiteSpace(folder) || exiting) return;
        try
        {
            var config = await api.BrokerConfig(currentSession.Token, lifetime.Token);
            if (exiting || IsDisposed || generation != brokerGeneration || session?.Token != currentSession.Token) return;
            brokerConfig = config;
            ConfigureBroker(folder, config);
        }
        catch (Exception) { }
    }

    private async Task<string> Discover(CancellationToken ct)
    {
        var options = await Profiles.FindAsync(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), preferences.LauncherExe, ct);
        ct.ThrowIfCancellationRequested();
        var previous = selected ?? session?.Folder;
        if (session?.Folder != null && !options.Any(p => p.Folder.Equals(session.Folder, StringComparison.OrdinalIgnoreCase)))
            options.Add(new Profile("Сохраненная сборка", session.Folder));
        if (previous != null && !options.Any(p => p.Folder.Equals(previous, StringComparison.OrdinalIgnoreCase)))
            options.Add(new Profile("Выбранная сборка", previous));
        profiles.Items.Clear();
        foreach (var item in options)
            if (!profiles.Items.Cast<Profile>().Any(p => p.Folder.Equals(item.Folder, StringComparison.OrdinalIgnoreCase)))
                profiles.Items.Add(item);
        profiles.SelectedIndex = previous == null ? -1 : profiles.Items.Cast<Profile>().ToList()
            .FindIndex(p => p.Folder.Equals(previous, StringComparison.OrdinalIgnoreCase));
        if (profiles.SelectedIndex < 0 && profiles.Items.Count > 0) profiles.SelectedIndex = 0;
        return profiles.Items.Count == 0 ? "Стандартные сборки не найдены. Укажите папку вручную." : $"Найдено сборок: {profiles.Items.Count}. Проверьте путь перед установкой.";
    }

    private async Task<string> Play(CancellationToken ct)
    {
        var profile = profiles.SelectedItem as Profile;
        var launcher = preferences.LauncherExe;
        if (profile != null && profile.LauncherExe == null)
        {
            var discovered = await Profiles.FindAsync(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), launcher, ct);
            profile = discovered.FirstOrDefault(p => string.Equals(p.Folder, profile.Folder, StringComparison.OrdinalIgnoreCase)) ?? profile;
        }
        ct.ThrowIfCancellationRequested();
        if (!launchGame(Profiles.StartInfo(profile, launcher))) return "Не удалось запустить лаунчер.";
        return "Лаунчер запущен.";
    }

    private Task<string> Browse(CancellationToken ct)
    {
        using var dialog = new FolderBrowserDialog { Description = "Папка игры, содержащая mods", ShowNewFolderButton = false };
        if (dialog.ShowDialog(this) != DialogResult.OK) return Task.FromResult("Выбор отменен.");
        var item = new Profile("Выбрано вручную", dialog.SelectedPath);
        if (Path.GetFileName(item.Folder).Equals("mods", StringComparison.OrdinalIgnoreCase))
            throw new IOException("Выберите родительскую папку каталога mods.");
        var existing = profiles.Items.Cast<Profile>().ToList().FindIndex(p => p.Folder.Equals(item.Folder, StringComparison.OrdinalIgnoreCase));
        profiles.SelectedIndex = existing >= 0 ? existing : profiles.Items.Add(item);
        return Task.FromResult("Папка выбрана. Файлы еще не изменены.");
    }

    private void Toggle()
    {
        bool enabled = automatic.Checked;
        if (session == null || active != null || (enabled && !same)) { RefreshActions(); return; }
        if (enabled && !Confirm("Периодическое обновление", "Каждые 30 минут MediaChat будет загружать и устанавливать моды без дополнительных запросов в папку:\n\n" +
            session.Folder + "\n\nУстаревшие моды MediaChat будут отключены. Разрешить обновления?"))
        { RefreshActions(); return; }
        session.Automatic = enabled;
        try
        {
            storage.Remember(session);
            if (!enabled) { updateDeferred = false; deferredNotified = false; updates.Interval = RegularUpdateIntervalMs; }
            SetTrayStatus(enabled ? "автообновление включено" : null);
            status.Text = enabled ? "Обновления включены." : "Обновления отключены.";
        }
        catch (Exception ex) { session.Automatic = !enabled; status.Text = ex.Message; }
        RefreshActions();
    }

    private bool Confirm(string title, string message, Form owner = null) =>
        confirmAction != null
            ? confirmAction(title, message)
            : MessageBox.Show(owner ?? this, message, title, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes;

    private string DisableAutomatic()
    {
        if (session == null || !session.Automatic) return null;
        session.Automatic = false;
        try { storage.Remember(session); }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is CryptographicException)
        { return "Не удалось сохранить отключение автообновления: " + ex.Message; }
        return null;
    }

    internal async Task<string> UpdatePack(bool background, CancellationToken ct)
    {
        var folder = background ? session?.Folder : selected;
        var token = session.Token;
        try { Paths.Local(folder); }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
        {
            var saveError = DisableAutomatic();
            if (saveError != null) throw new IOException(saveError, ex);
            throw;
        }
        var blocked = gameCheck(folder);
        if (blocked != null) throw new GameRunningException(blocked);
        var pack = await api.Manifest(token, ct);
        Installer.Validate(pack);
        var files = pack.mods.Concat(pack.files ?? Array.Empty<Mod>()).ToArray();
        if (files.Length == 0) return "На сервере пока нет файлов сборки.";
        if (!background)
        {
            var names = string.Join("\n", files.Take(8).Select(m => m.path ?? "mods/" + m.name));
            if (files.Length > 8) names += "\nИ еще " + (files.Length - 8);
            if (!Confirm("Установка сборки", $"Версия {pack.version}, файлов: {files.Length}\n{names}\n\nПапка сборки:\n{folder}\n\n" +
                "Закройте игру. Моды выполняют код при запуске Minecraft. Продолжайте, только если доверяете серверу. " +
                "Устаревшие файлы MediaChat будут отключены. При смене сборки автоматическое обновление выключится.\n\nУстановить набор?"))
                return "Установка отменена.";
        }
        if (!background && !same)
        {
            var saved = new Session { Token = token, Folder = folder, Automatic = false };
            session = saved;
            try { storage.Remember(saved); }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is CryptographicException)
            { return "Не удалось сохранить выбранную сборку и отключить прежнее автообновление. Установка не началась. " + ex.Message; }
        }
        status.Text = "Проверяем файлы и устанавливаем набор...";
        var result = await Task.Run(() => installer.Install(folder, pack, token, ct), ct);
        RefreshManagedFlag();
        RefreshMetricsStatus();
        _ = RefreshMetricsConfigAsync();
        if (updateDeferred && (background || same))
        {
            updateDeferred = false;
            deferredNotified = false;
            updates.Interval = RegularUpdateIntervalMs;
            SetTrayStatus(session?.Automatic == true ? "автообновление включено" : null);
        }
        return result;
    }

    private async Task<string> Diagnose(CancellationToken ct)
    {
        var folder = selected;
        using var form = new Form
        {
            Text = "Диагностика MediaChat", Font = Font, StartPosition = FormStartPosition.CenterParent,
            MinimizeBox = false, MaximizeBox = false, FormBorderStyle = FormBorderStyle.FixedDialog, ClientSize = new Size(590, 260)
        };
        var description = Caption("Собрать локально версию Windows, число процессоров, объем свободной и общей памяти, загрузку ЦП за секунду?\n\nВыбранная папка сборки: " + (folder ?? "не выбрана") + "\n\nАвтоматические метрики: " + metricsTracker.StatusSummary + "\nРучные отчеты отправляются отдельно.\n\nДалее вы сможете изменить текст или закрыть его без отправки.");
        description.MaximumSize = new Size(545, 0);
        var logs = new CheckBox { Text = "Добавить очищенные события logs/latest.log выбранной сборки", AutoSize = true, Enabled = folder != null };
        var collect = ActionButton("Собрать локально", true);
        collect.DialogResult = DialogResult.OK;
        var close = ActionButton("Отмена");
        close.DialogResult = DialogResult.Cancel;
        var area = new FlowLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(14), FlowDirection = FlowDirection.TopDown, AutoScroll = true, WrapContents = false };
        area.Controls.AddRange(new Control[] { description, logs, Row(collect, close) });
        form.Controls.Add(area);
        form.CancelButton = close;
        if (form.ShowDialog(this) != DialogResult.OK) return "Сбор данных отменен.";
        status.Text = "Собираем данные локально...";
        var includeLogs = logs.Checked;
        var report = await Task.Run(() => Diagnostics.Collect(folder, includeLogs, ct), ct);
        ct.ThrowIfCancellationRequested();
        using var preview = new Form { Text = "Предпросмотр отчета", StartPosition = FormStartPosition.CenterParent, Font = Font, ClientSize = new Size(640, 450), MinimumSize = new Size(570, 360) };
        var editor = new TextBox { Multiline = true, Text = report, ScrollBars = ScrollBars.Vertical, Dock = DockStyle.Fill, MaxLength = 131072 };
        var send = ActionButton("Отправить отчет", true);
        send.Enabled = session != null;
        send.DialogResult = DialogResult.OK;
        var discard = ActionButton("Закрыть без отправки");
        discard.DialogResult = DialogResult.Cancel;
        var validation = Caption("");
        validation.ForeColor = Color.Firebrick;
        var footer = Row(discard, send);
        footer.Dock = DockStyle.Bottom;
        validation.Dock = DockStyle.Bottom;
        var note = Caption(session == null ? "Для отправки войдите в аккаунт и соберите отчет заново." :
            "Проверьте и при желании измените текст. Получатель: " + api.Origin + " (" + account.Text + ")");
        note.Dock = DockStyle.Top;
        note.Padding = new Padding(4, 8, 4, 8);
        preview.Controls.AddRange(new Control[] { editor, footer, validation, note });
        preview.CancelButton = discard;
        preview.FormClosing += (_, e) =>
        {
            if (preview.DialogResult != DialogResult.OK) return;
            var error = ReportValidationError(editor.Text);
            if (error != null)
            {
                validation.Text = error;
                e.Cancel = true;
            }
            else validation.Text = "";
        };
        if (preview.ShowDialog(this) != DialogResult.OK || session == null) return "Отчет не отправлен.";
        await api.Report(session.Token, editor.Text, ct);
        return "Отчет отправлен.";
    }

    internal static string ReportValidationError(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return "Отчет не может быть пустым.";
        return Encoding.UTF8.GetByteCount(text) > 128 * 1024 ? "Отчет должен занимать не более 128 КиБ в UTF-8." : null;
    }
}
