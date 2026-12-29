using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Reflection;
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
    [STAThread]
    private static void Main()
    {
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
            using var api = new Api(Environment.GetEnvironmentVariable("MEDIA_CHAT_URL"));
            var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MediaChat", "Desktop");
            using var window = new Window(api, new Storage(root, api.Origin));
            var handle = window.Handle;
            var listener = ThreadPool.RegisterWaitForSingleObject(wake, (_, _) =>
            {
                try { window.BeginInvoke(new Action(window.Restore)); }
                catch (InvalidOperationException) { }
            }, null, Timeout.Infinite, false);
            try { Application.Run(window); }
            finally { listener.Unregister(null); }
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
    private readonly Func<string, string, bool> confirmAction;
    private readonly DesktopMetricsTracker metricsTracker = new();
    private readonly MetricsClient metricsClient;
    private readonly bool ownsMetricsClient;
    private int metricsGeneration;
    private readonly Func<string, string> gameCheck;
    private readonly Installer installer;
    private readonly NotifyIcon tray;
    private readonly ToolStripMenuItem appUpdateMenuItem;
    private readonly System.Windows.Forms.Timer updates = new() { Interval = RegularUpdateIntervalMs };
    private readonly Label account = Caption("Вход не выполнен");
    private readonly Label appVersion = Caption("");
    private readonly Label metricsStatus = Caption("");
    private readonly Label status = Caption("");
    private readonly Button login = ActionButton("Войти в браузере", true);
    private readonly Button search = ActionButton("Найти сборки");
    private readonly Button browse = ActionButton("Выбрать папку");
    private readonly Button install = ActionButton("Установить или обновить", true);
    private readonly Button diagnostic = ActionButton("Диагностика");
    private readonly Button cancel = ActionButton("Отменить");
    private readonly Button appUpdate = ActionButton("Обновить приложение");
    private readonly CheckBox automatic = new() { AutoSize = true, Text = "Обновлять эту сборку каждые 30 минут, пока MediaChat работает", Margin = new Padding(3, 10, 0, 14) };
    private readonly ComboBox profiles = new() { Dock = DockStyle.Fill, DropDownStyle = ComboBoxStyle.DropDownList, DropDownWidth = 850 };
    private readonly TextBox path = new() { BorderStyle = BorderStyle.None, ReadOnly = true, BackColor = Color.White, ForeColor = Color.DimGray, Dock = DockStyle.Fill, TabStop = false };
    private Session session;
    private CancellationTokenSource active;
    private bool exiting;
    private bool updateDeferred;
    private bool deferredNotified;
    private bool selectedManaged;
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

    internal Window(Api api, Storage storage, Func<string, string> gameCheck = null,
        SelfUpdateManager selfUpdater = null, Func<string, string, bool> launchHelper = null,
        Func<string, string, bool> confirmAction = null, MetricsClient metricsClient = null)
    {
        this.api = api;
        this.storage = storage;
        this.metricsClient = metricsClient ?? new MetricsClient(api.Origin);
        ownsMetricsClient = metricsClient == null;
        this.selfUpdater = selfUpdater ?? new SelfUpdateManager(
            api.Origin,
            Path.Combine(storage.Root, "updater"),
            typeof(Window).Assembly.GetName().Version);
        ownsSelfUpdater = selfUpdater == null;
        this.launchHelper = launchHelper ?? ((exe, args) =>
            Process.Start(new ProcessStartInfo(exe, args) { UseShellExecute = false }) != null);
        this.confirmAction = confirmAction;
        broker = new Broker((server, nonce, ct) =>
        {
            if (session == null) throw new InvalidOperationException("Войдите в MediaChat в приложении.");
            return api.BrokerCode(session.Token, server, nonce, ct);
        });
        this.gameCheck = gameCheck ?? GameProcess.Check;
        installer = new Installer(storage, api, this.gameCheck);
        Text = "MediaChat";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Font = new Font("Segoe UI", 10);
        BackColor = Color.White;
        ForeColor = Color.FromArgb(29, 38, 63);
        AutoScaleMode = AutoScaleMode.Dpi;
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(700, 620);
        MinimumSize = new Size(700, 600);

        var menu = new ContextMenuStrip();
        menu.Items.Add("Открыть MediaChat", null, (_, _) => Restore());
        menu.Items.Add("Проверить обновления", null, (_, _) => { Restore(); if (install.Enabled) install.PerformClick(); });
        appUpdateMenuItem = new ToolStripMenuItem("Обновить приложение", null, (_, _) =>
        {
            Restore();
            if (appUpdate.Enabled) appUpdate.PerformClick();
        });
        menu.Items.Add(appUpdateMenuItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Завершить работу", null, (_, _) => Exit());
        tray = new NotifyIcon { Text = Text, Icon = Icon, ContextMenuStrip = menu };
        tray.DoubleClick += (_, _) => Restore();

        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, Padding = new Padding(24, 16, 24, 14), AutoScroll = true };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        var title = Caption("MediaChat", 19);
        var server = Caption(api.Origin);
        server.ForeColor = Color.DimGray;
        appVersion.ForeColor = Color.DimGray;
        appVersion.MaximumSize = new Size(610, 0);
        var heading = Caption("Сборка Minecraft", 13);
        var hint = Caption("Выберите папку игры, в которой находится или будет создан каталог mods.");
        hint.ForeColor = Color.DimGray;
        metricsStatus.ForeColor = Color.DimGray;
        metricsStatus.MaximumSize = new Size(610, 0);
        var hide = ActionButton("Свернуть в трей");
        var close = ActionButton("Завершить работу");
        layout.Controls.Add(title);
        layout.Controls.Add(server);
        layout.Controls.Add(appVersion);
        layout.Controls.Add(Row(login, account));
        layout.Controls.Add(heading);
        layout.Controls.Add(hint);
        layout.Controls.Add(Row(search, browse));
        layout.Controls.Add(profiles);
        layout.Controls.Add(path);
        layout.Controls.Add(automatic);
        layout.Controls.Add(metricsStatus);
        layout.Controls.Add(Row(install, diagnostic, cancel));
        status.MaximumSize = new Size(610, 0);
        status.ForeColor = Color.FromArgb(40, 71, 160);
        layout.Controls.Add(status);
        layout.Controls.Add(Row(appUpdate, hide, close));
        Controls.Add(layout);

        login.Click += (_, _) => Run(session == null ? "Открываем браузер..." : "Выходим...", Authenticate);
        search.Click += (_, _) => Run("Ищем стандартные сборки...", Discover);
        browse.Click += (_, _) => Run("Выберите папку игры.", Browse);
        profiles.SelectedIndexChanged += (_, _) => { RefreshManagedFlag(); RefreshActions(); _ = LoadBrokerConfig(); _ = RefreshMetricsConfigAsync(); };
        automatic.Click += (_, _) => Toggle();
        install.Click += (_, _) => Run("Получаем список модов...", ct => UpdatePack(false, ct));
        diagnostic.Click += (_, _) => Run("Ожидаем согласия на сбор данных.", Diagnose);
        appUpdate.Click += (_, _) => Run("Проверяем обновление приложения...", ct => CheckSelfUpdateAsync(false, ct));
        cancel.Click += (_, _) => active?.Cancel();
        hide.Click += (_, _) => Hide();
        close.Click += (_, _) => Exit();
        updates.Tick += async (_, _) =>
        {
            if (active != null) return;
            if (!updateDeferred && this.selfUpdater.HasTrustedKeys)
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
            if (this.selfUpdater.HasTrustedKeys)
                await RunAsync("Проверяем обновление приложения...", ct => CheckSelfUpdateAsync(true, ct), true);
        };
        Resize += (_, _) => { if (WindowState == FormWindowState.Minimized) Hide(); };
        FormClosing += (_, e) =>
        {
            if (e.CloseReason != CloseReason.UserClosing || exiting) return;
            e.Cancel = true;
            Hide();
        };
        Disposed += (_, _) =>
        {
            if (ownsSelfUpdater) this.selfUpdater.Dispose();
            if (ownsMetricsClient) this.metricsClient.Dispose();
            broker.Dispose();
            updates.Dispose();
            tray.Visible = false;
            tray.Dispose();
            menu.Dispose();
        };
    }

    private static Label Caption(string text, int size = 10) => new()
    {
        AutoSize = true, Text = text, UseMnemonic = false, Margin = new Padding(3, 7, 3, 4),
        Font = new Font("Segoe UI", size, size > 10 ? FontStyle.Bold : FontStyle.Regular)
    };

    private static Button ActionButton(string text, bool main = false)
    {
        var b = new Button
        {
            Text = text, AutoSize = true, Padding = new Padding(9, 3, 9, 3), Cursor = Cursors.Hand,
            FlatStyle = FlatStyle.Flat, BackColor = main ? Color.FromArgb(50, 81, 210) : Color.FromArgb(239, 242, 251),
            ForeColor = main ? Color.White : Color.FromArgb(30, 46, 90)
        };
        b.FlatAppearance.BorderSize = 0;
        return b;
    }

    private static FlowLayoutPanel Row(params Control[] controls)
    {
        var row = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Dock = DockStyle.Fill, Margin = new Padding(0, 5, 0, 5) };
        row.Controls.AddRange(controls);
        return row;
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
        Show();
        WindowState = FormWindowState.Normal;
        Activate();
    }

    private void Exit()
    {
        exiting = true;
        if (active == null) Close();
        else active.Cancel();
    }

    private void RefreshAppVersionLabel(string notice = null)
    {
        var ver = typeof(Window).Assembly.GetName().Version?.ToString() ?? "0.3.0.0";
        var mode = selfUpdater.HasTrustedKeys
            ? "подписанные обновления включены"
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
        if (currentSession == null || !managed || string.IsNullOrWhiteSpace(currentFolder))
        {
            RefreshMetricsStatus();
            return;
        }
        try
        {
            await metricsTracker.RefreshConfigAsync(currentFolder, true, true, metricsClient, currentSession.Token, CancellationToken.None).ConfigureAwait(false);
        }
        catch { return; }
        if (IsDisposed || gen != metricsGeneration) return;
        Action apply = () =>
        {
            if (IsDisposed || gen != metricsGeneration) return;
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
        var ready = active == null;
        login.Text = session == null ? "Войти в браузере" : "Выйти из аккаунта";
        login.Enabled = search.Enabled = browse.Enabled = profiles.Enabled = ready;
        install.Enabled = ready && selected != null && session != null;
        diagnostic.Enabled = ready;
        appUpdate.Enabled = ready;
        appUpdateMenuItem.Enabled = ready;
        automatic.Enabled = ready && (same || session?.Automatic == true);
        automatic.Checked = session?.Automatic == true;
        automatic.Text = automatic.Checked && !same ? "Обновления включены для ранее выбранной сборки. Снять для отключения" :
            "Обновлять эту сборку каждые 30 минут, пока MediaChat работает";
        updates.Enabled = (session?.Automatic == true && session.Folder != null) || selfUpdater.HasTrustedKeys;
        cancel.Visible = !ready;
        path.Text = selected ?? "";
        RefreshMetricsStatus();
    }

    private async void Run(string progress, Func<CancellationToken, Task<string>> action, bool background = false) =>
        await RunAsync(progress, action, background);

    internal async Task RunAsync(string progress, Func<CancellationToken, Task<string>> action, bool background = false)
    {
        if (active != null || exiting) return;
        active = new CancellationTokenSource();
        status.Text = progress;
        if (background) SetTrayStatus("проверка обновлений...");
        RefreshActions();
        try
        {
            var message = await action(active.Token);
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
            if (ex is ApiError error && error.Status == HttpStatusCode.Unauthorized)
            {
                session = null;
                account.Text = "Вход не выполнен";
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
            RefreshActions();
            if (exiting) Close();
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
        catch (Exception ex) when (ex is CryptographicException || ex is IOException || ex is FormatException || ex is ArgumentException)
        {
            session = null;
            account.Text = "Вход не выполнен";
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
        account.Text = (await api.Me(session.Token, ct)).name;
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
        if (background)
        {
            RefreshAppVersionLabel($"Доступна версия {targetVersion}.");
            return $"Подготовлено обновление приложения до версии {targetVersion}. Нажмите «Обновить приложение» для установки.";
        }

        var notes = result.Envelope?.metadata?.notes;
        var notesBlock = string.IsNullOrWhiteSpace(notes)
            ? ""
            : "\n\nИзменения:\n" + (notes.Length <= 500 ? notes : notes.Substring(0, 500) + "...");
        if (!Confirm("Обновление приложения",
            $"Подготовлена подписанная версия MediaChat {targetVersion}.{notesBlock}\n\n" +
            "Приложение закроется, заменит исполняемый файл с проверкой подписи и запустится снова. Продолжить?"))
        {
            RefreshAppVersionLabel($"Доступна версия {targetVersion}.");
            return "Установка обновления приложения отменена. Подготовленный файл сохранен.";
        }

        var helper = selfUpdater.PrepareHelperCopy(Application.ExecutablePath);
        if (!launchHelper(helper, $"{SelfUpdateApplier.ApplyArg} \"{result.PlanPath}\""))
            return "Не удалось запустить помощник обновления. Текущая версия не изменена.";

        exiting = true;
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
                Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true });
            }, ct);
            var signed = new Session { Token = result.token };
            storage.Remember(signed);
            session = signed;
            account.Text = result.user.name;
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
        account.Text = "Вход не выполнен";
        try { await api.Logout(token, ct); }
        catch (ApiError ex) when (ex.Status == HttpStatusCode.Unauthorized) { }
        catch (Exception) { return "Локальный сеанс удален. Сервер не подтвердил выход. Отзовите сеанс на сайте."; }
        return "Вы вышли из аккаунта. Обновления остановлены.";
    }

    private void ConfigureBroker()
    {
        var folder = selected ?? session?.Folder;
        if (session == null || brokerConfig == null || string.IsNullOrWhiteSpace(folder)) return;
        if (!broker.IsConfigured(folder, brokerConfig.networkId)
            && !Confirm("Доверенная сборка", "Разрешить выбранному экземпляру Minecraft использовать единый вход MediaChat и адреса этой сети?\n\n" + folder)) return;
        try { broker.Configure(folder, brokerConfig.api, brokerConfig.networkId, brokerConfig.trustedServers); }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is ArgumentException)
        { status.Text = "Не удалось передать настройки доверенной сети в выбранную сборку: " + ex.Message; }
    }

    private async Task LoadBrokerConfig()
    {
        if (session == null || string.IsNullOrWhiteSpace(selected)) return;
        try
        {
            brokerConfig = await api.BrokerConfig(session.Token, CancellationToken.None);
            ConfigureBroker();
        }
        catch (Exception) { brokerConfig = null; }
    }

    private async Task<string> Discover(CancellationToken ct)
    {
        var options = await Task.Run(() => Profiles.Find(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData)), ct);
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

    private bool Confirm(string title, string message) =>
        confirmAction != null
            ? confirmAction(title, message)
            : MessageBox.Show(this, message, title, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes;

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
