// QQ 机器人控制台 —— Windows 桌面窗口宿主
//
// 职责：
//   1. 找到应用根目录与内嵌的 Node 运行时；
//   2. 读取 data/config.json 的 host/port，若本机尚无控制台服务则自动拉起
//      node src/index.mjs（隐藏控制台窗口，日志写入 data/desktop.log）；
//   3. 用 WebView2（系统自带 Edge 内核）承载控制台界面，并提供原生窗口；
//   4. 关闭窗口时通过 Job Object 结束自己拉起的后端进程，避免残留孤儿 node。
//
// 编译：见 desktop/build.ps1（.NET Framework 4.x 自带 csc.exe，零 SDK 依赖）。
// 注意：csc.exe 4.8 使用 C# 5 编译器，本文件刻意不使用 C# 6+ 语法。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace QQBotConsoleDesktop
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.ThreadException += delegate(object sender, System.Threading.ThreadExceptionEventArgs e)
            {
                MessageBox.Show(
                    "界面出现未预期的错误：\n\n" + e.Exception.Message,
                    "QQ 机器人控制台",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            };
            Application.Run(new MainForm());
        }
    }

    internal sealed class MainForm : Form
    {
        // ------------------------------------------------------------ 状态

        private string _rootDir;
        private string _connectHost;
        private int _port;
        private string _baseUrl;
        private bool _serverReady;
        private bool _ownsBackend;
        private string _lastError;

        private Process _nodeProcess;
        private IntPtr _jobHandle = IntPtr.Zero;

        private WebView2 _webView;
        private bool _webViewReady;

        private Panel _loadingPanel;
        private Panel _card;
        private Label _titleLabel;
        private Label _statusLabel;
        private Label _detailLabel;
        private Button _retryButton;
        private Button _openBrowserButton;

        private readonly object _logLock = new object();
        private string _logPath;

        private bool _dark;

        // ------------------------------------------------------------ Win32

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(
            IntPtr hJob,
            int infoClass,
            ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        private const int JobObjectExtendedLimitInformation = 9;

        // ------------------------------------------------------------ 构造

        public MainForm()
        {
            _dark = IsSystemDark();

            Text = "QQ 机器人控制台";
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(1300, 840);
            MinimumSize = new Size(960, 620);
            BackColor = _dark ? Color.FromArgb(31, 31, 31) : Color.FromArgb(243, 243, 243);
            Font = new Font("Microsoft YaHei UI", 9F);

            try
            {
                using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("QQBotConsole.app.ico"))
                {
                    if (s != null) Icon = new Icon(s);
                }
            }
            catch { /* 图标加载失败不影响运行 */ }
            if (Icon == null)
            {
                try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            }

            BuildLoadingUi();

            // WebView2 必须先可见地加入窗体，才能正常初始化核心
            _webView = new WebView2();
            _webView.Dock = DockStyle.Fill;
            _webView.DefaultBackgroundColor = _dark ? Color.FromArgb(31, 31, 31) : Color.FromArgb(243, 243, 243);
            Controls.Add(_webView);
            Controls.Add(_loadingPanel);
            _loadingPanel.BringToFront();

            Shown += delegate { StartAsync(); };
        }

        // ------------------------------------------------------------ 生命周期

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyTitleBarTheme();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            base.OnFormClosing(e);
            ShutdownBackend();
        }

        private void ApplyTitleBarTheme()
        {
            try
            {
                int value = _dark ? 1 : 0;
                // 20 = DWMWA_USE_IMMERSIVE_DARK_MODE（Win10 20H1+），19 = 早期预览版
                DwmSetWindowAttribute(Handle, 20, ref value, sizeof(int));
                DwmSetWindowAttribute(Handle, 19, ref value, sizeof(int));
            }
            catch { /* 旧版 Windows 忽略 */ }
        }

        private static bool IsSystemDark()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(
                    @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    if (key != null)
                    {
                        object v = key.GetValue("AppsUseLightTheme");
                        if (v is int) return ((int)v) == 0;
                    }
                }
            }
            catch { /* 忽略 */ }
            return false;
        }

        // ------------------------------------------------------------ 界面

        private void BuildLoadingUi()
        {
            Color bg = _dark ? Color.FromArgb(31, 31, 31) : Color.FromArgb(243, 243, 243);
            Color cardBg = _dark ? Color.FromArgb(43, 43, 43) : Color.White;
            Color border = _dark ? Color.FromArgb(61, 61, 61) : Color.FromArgb(229, 229, 229);
            Color text = _dark ? Color.FromArgb(242, 242, 242) : Color.FromArgb(27, 27, 27);
            Color muted = _dark ? Color.FromArgb(168, 168, 168) : Color.FromArgb(95, 99, 104);
            Color brand = _dark ? Color.FromArgb(76, 194, 255) : Color.FromArgb(15, 108, 189);

            _loadingPanel = new Panel();
            _loadingPanel.Dock = DockStyle.Fill;
            _loadingPanel.BackColor = bg;

            _card = new Panel();
            _card.Size = new Size(520, 286);
            _card.BackColor = cardBg;
            _card.Paint += delegate(object sender, PaintEventArgs e)
            {
                using (Pen p = new Pen(border))
                {
                    e.Graphics.DrawRectangle(p, 0, 0, _card.Width - 1, _card.Height - 1);
                }
            };

            _titleLabel = new Label();
            _titleLabel.Text = "QQ 机器人控制台";
            _titleLabel.Font = new Font("Microsoft YaHei UI", 17F, FontStyle.Bold);
            _titleLabel.ForeColor = text;
            _titleLabel.AutoSize = true;
            _titleLabel.Location = new Point(36, 32);
            _card.Controls.Add(_titleLabel);

            _statusLabel = new Label();
            _statusLabel.Text = "正在启动…";
            _statusLabel.Font = new Font("Microsoft YaHei UI", 10.5F, FontStyle.Bold);
            _statusLabel.ForeColor = text;
            _statusLabel.AutoSize = true;
            _statusLabel.Location = new Point(38, 94);
            _card.Controls.Add(_statusLabel);

            _detailLabel = new Label();
            _detailLabel.Text = "";
            _detailLabel.Font = new Font("Microsoft YaHei UI", 9F);
            _detailLabel.ForeColor = muted;
            _detailLabel.Location = new Point(38, 126);
            _detailLabel.Size = new Size(444, 84);
            _detailLabel.AutoEllipsis = true;
            _card.Controls.Add(_detailLabel);

            _retryButton = new Button();
            _retryButton.Text = "重试";
            _retryButton.Location = new Point(38, 226);
            _retryButton.Size = new Size(92, 34);
            _retryButton.FlatStyle = FlatStyle.Flat;
            _retryButton.FlatAppearance.BorderSize = 0;
            _retryButton.BackColor = brand;
            _retryButton.ForeColor = _dark ? Color.FromArgb(0, 36, 58) : Color.White;
            _retryButton.Cursor = Cursors.Hand;
            _retryButton.Visible = false;
            _retryButton.Click += delegate { StartAsync(); };
            _card.Controls.Add(_retryButton);

            _openBrowserButton = new Button();
            _openBrowserButton.Text = "在浏览器中打开";
            _openBrowserButton.Location = new Point(140, 226);
            _openBrowserButton.Size = new Size(140, 34);
            _openBrowserButton.FlatStyle = FlatStyle.Flat;
            _openBrowserButton.FlatAppearance.BorderColor = border;
            _openBrowserButton.FlatAppearance.BorderSize = 1;
            _openBrowserButton.BackColor = cardBg;
            _openBrowserButton.ForeColor = text;
            _openBrowserButton.Cursor = Cursors.Hand;
            _openBrowserButton.Visible = false;
            _openBrowserButton.Click += delegate { OpenExternal(_baseUrl); };
            _card.Controls.Add(_openBrowserButton);

            _loadingPanel.Controls.Add(_card);
            _loadingPanel.Resize += delegate { CenterCard(); };
            CenterCard();
        }

        private void CenterCard()
        {
            if (_loadingPanel == null || _card == null) return;
            _card.Left = Math.Max(0, (_loadingPanel.ClientSize.Width - _card.Width) / 2);
            _card.Top = Math.Max(0, (_loadingPanel.ClientSize.Height - _card.Height) / 2);
        }

        private void ShowLoading(string status, string detail)
        {
            if (InvokeRequired) { BeginInvoke((Action)delegate { ShowLoading(status, detail); }); return; }
            _loadingPanel.Visible = true;
            _loadingPanel.BringToFront();
            _statusLabel.Text = status;
            _detailLabel.Text = detail ?? "";
            _retryButton.Visible = false;
            _openBrowserButton.Visible = false;
        }

        private void ShowError(string message)
        {
            if (InvokeRequired) { BeginInvoke((Action)delegate { ShowError(message); }); return; }
            _lastError = message;
            _loadingPanel.Visible = true;
            _loadingPanel.BringToFront();
            _statusLabel.Text = "无法打开控制台";
            _detailLabel.Text = message ?? "未知错误";
            _retryButton.Visible = true;
            _openBrowserButton.Visible = _serverReady && !string.IsNullOrEmpty(_baseUrl);
            Log("错误：" + message);
        }

        // ------------------------------------------------------------ 启动流程

        private async void StartAsync()
        {
            try
            {
                ShowLoading("正在启动服务…", "首次启动可能需要几秒钟");
                _serverReady = false;

                if (_rootDir == null)
                {
                    _rootDir = FindAppRoot();
                    ReadEndpoints();
                    PrepareLogFile();
                }

                Log("桌面宿主启动：root=" + _rootDir + " url=" + _baseUrl);

                if (IsOurServer(_baseUrl))
                {
                    _ownsBackend = false;
                    Log("检测到已有控制台服务在运行，直接复用");
                }
                else
                {
                    // 上一次失败可能留下进程，先清掉
                    ShutdownBackend();

                    string node = FindNode(_rootDir);
                    if (node == null)
                    {
                        throw new ApplicationException(
                            "未找到 Node 运行时。\n请安装 Node.js 20 或更高版本，或使用包含 runtime\\node.exe 的完整安装包。");
                    }
                    StartNode(node);
                    _ownsBackend = true;

                    bool ready = await WaitForServer(30000);
                    if (!ready)
                    {
                        string reason;
                        if (_nodeProcess != null && _nodeProcess.HasExited)
                        {
                            reason = "后端进程已退出（退出码 " + _nodeProcess.ExitCode + "）。";
                        }
                        else
                        {
                            reason = "等待后端服务就绪超时。";
                        }
                        string tail = TailLog(900);
                        throw new ApplicationException(
                            reason + "请检查端口 " + _port + " 是否被占用。\n" +
                            (tail.Length > 0 ? tail : "详细日志见 " + _logPath));
                    }
                }
                _serverReady = true;

                await EnsureWebViewAsync();
                _loadingPanel.Visible = false;
                _webView.Visible = true;
                _webView.BringToFront();
                _webView.CoreWebView2.Navigate(_baseUrl);
                Log("界面已加载：" + _baseUrl);
            }
            catch (Exception ex)
            {
                ShowError(ex.Message);
            }
        }

        private async Task<bool> WaitForServer(int timeoutMs)
        {
            DateTime deadline = DateTime.Now.AddMilliseconds(timeoutMs);
            while (DateTime.Now < deadline)
            {
                if (IsOurServer(_baseUrl)) return true;
                if (_nodeProcess != null && _nodeProcess.HasExited) return false;
                await Task.Delay(250);
            }
            return false;
        }

        private void StartNode(string nodePath)
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = nodePath;
            psi.Arguments = "\"src/index.mjs\"";
            psi.WorkingDirectory = _rootDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            psi.EnvironmentVariables["QQBOT_DESKTOP"] = "1";

            Process p = new Process();
            p.StartInfo = psi;
            p.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e)
            {
                if (e.Data != null) Log("[node] " + e.Data);
            };
            p.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e)
            {
                if (e.Data != null) Log("[node:err] " + e.Data);
            };

            if (!p.Start())
            {
                throw new ApplicationException("无法启动后端进程。");
            }
            _nodeProcess = p;
            AssignToJob(p);
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            Log("已启动后端进程 PID=" + p.Id + " node=" + nodePath);
        }

        private void ShutdownBackend()
        {
            if (!_ownsBackend) return;
            try
            {
                if (_jobHandle != IntPtr.Zero)
                {
                    TerminateJobObject(_jobHandle, 1);
                }
                else if (_nodeProcess != null && !_nodeProcess.HasExited)
                {
                    _nodeProcess.Kill();
                }
            }
            catch { /* 进程可能已经退出 */ }

            try
            {
                if (_jobHandle != IntPtr.Zero)
                {
                    CloseHandle(_jobHandle);
                    _jobHandle = IntPtr.Zero;
                }
            }
            catch { }

            try
            {
                if (_nodeProcess != null)
                {
                    _nodeProcess.WaitForExit(1200);
                }
            }
            catch { }

            _ownsBackend = false;
            _nodeProcess = null;
        }

        private void AssignToJob(Process p)
        {
            try
            {
                IntPtr job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero) return;

                JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, (uint)length);

                if (AssignProcessToJobObject(job, p.Handle))
                {
                    _jobHandle = job;
                }
                else
                {
                    CloseHandle(job);
                }
            }
            catch { /* Job 失败时退回到直接 Kill */ }
        }

        // ------------------------------------------------------------ WebView2

        private async Task EnsureWebViewAsync()
        {
            if (_webViewReady && _webView != null && _webView.CoreWebView2 != null) return;

            string version = null;
            try
            {
                version = CoreWebView2Environment.GetAvailableBrowserVersionString();
            }
            catch
            {
                version = null;
            }
            if (string.IsNullOrEmpty(version))
            {
                throw new ApplicationException(
                    "未检测到 Microsoft Edge WebView2 运行时。\n" +
                    "请安装 WebView2 Runtime（Windows 11 通常已自带），或点击下方「在浏览器中打开」。");
            }

            string dataFolder = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "QQBotConsole", "WebView2");
            Directory.CreateDirectory(dataFolder);

            CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, dataFolder, null);
            await _webView.EnsureCoreWebView2Async(env);

            CoreWebView2 core = _webView.CoreWebView2;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDevToolsEnabled = true;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.IsZoomControlEnabled = true;

            core.NewWindowRequested += OnNewWindowRequested;
            core.NavigationStarting += OnNavigationStarting;

            _webViewReady = true;
        }

        private bool IsLocalUrl(string url)
        {
            if (string.IsNullOrEmpty(url)) return false;
            string prefix = "http://" + _connectHost + ":" + _port;
            return url.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            string uri = e.Uri ?? "";
            if (IsLocalUrl(uri)) return;
            if (uri.StartsWith("about:", StringComparison.OrdinalIgnoreCase)) return;
            if (uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase)) return;
            if (uri.StartsWith("blob:", StringComparison.OrdinalIgnoreCase)) return;
            // 外部链接交给系统默认浏览器，避免窗口变成网页浏览器
            e.Cancel = true;
            OpenExternal(uri);
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            string uri = e.Uri ?? "";
            if (IsLocalUrl(uri))
            {
                if (_webView != null && _webView.CoreWebView2 != null) _webView.CoreWebView2.Navigate(uri);
            }
            else if (uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
                  || uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                OpenExternal(uri);
            }
        }

        private void OpenExternal(string url)
        {
            if (string.IsNullOrEmpty(url)) return;
            if (!(url.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
               || url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))) return;
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = url,
                    UseShellExecute = true,
                });
            }
            catch { /* 打不开不影响窗口 */ }
        }

        // ------------------------------------------------------------ 配置 / 路径

        private static string FindAppRoot()
        {
            string envRoot = Environment.GetEnvironmentVariable("QQBOT_APP_ROOT");
            if (!string.IsNullOrEmpty(envRoot) && Directory.Exists(envRoot)) return Path.GetFullPath(envRoot);

            string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            for (int i = 0; i < 6 && !string.IsNullOrEmpty(dir); i++)
            {
                if (File.Exists(Path.Combine(dir, "package.json"))
                    && File.Exists(Path.Combine(dir, Path.Combine("src", "index.mjs"))))
                {
                    return dir;
                }
                DirectoryInfo parent = Directory.GetParent(dir);
                if (parent == null) break;
                dir = parent.FullName;
            }
            return AppDomain.CurrentDomain.BaseDirectory;
        }

        private string GetDataDir()
        {
            string env = Environment.GetEnvironmentVariable("QQBOT_DATA_DIR");
            if (!string.IsNullOrEmpty(env)) return Path.GetFullPath(env);
            return Path.Combine(_rootDir, "data");
        }

        private void ReadEndpoints()
        {
            string host = "127.0.0.1";
            int port = 8787;

            try
            {
                string cfgPath = Path.Combine(GetDataDir(), "config.json");
                if (File.Exists(cfgPath))
                {
                    string raw = File.ReadAllText(cfgPath, Encoding.UTF8);
                    JavaScriptSerializer ser = new JavaScriptSerializer();
                    Dictionary<string, object> obj = ser.Deserialize<Dictionary<string, object>>(raw);
                    if (obj != null)
                    {
                        object h;
                        if (obj.TryGetValue("host", out h) && h != null)
                        {
                            string hs = Convert.ToString(h).Trim();
                            if (hs.Length > 0) host = hs;
                        }
                        object p;
                        if (obj.TryGetValue("port", out p) && p != null)
                        {
                            try { port = Convert.ToInt32(p); } catch { port = 8787; }
                        }
                    }
                }
            }
            catch
            {
                host = "127.0.0.1";
                port = 8787;
            }

            if (host == "0.0.0.0" || host == "::" || host == "::0") host = "127.0.0.1";
            if (host == "*") host = "127.0.0.1";
            if (port <= 0 || port > 65535) port = 8787;

            _connectHost = host;
            _port = port;
            _baseUrl = "http://" + host + ":" + port + "/";
        }

        private static string FindNode(string rootDir)
        {
            string embedded = Path.Combine(rootDir, Path.Combine("runtime", "node.exe"));
            if (File.Exists(embedded)) return embedded;

            string local = Path.Combine(rootDir, "node.exe");
            if (File.Exists(local)) return local;

            string pathEnv = Environment.GetEnvironmentVariable("PATH");
            if (!string.IsNullOrEmpty(pathEnv))
            {
                foreach (string seg in pathEnv.Split(';'))
                {
                    string dir = seg.Trim().Trim('"');
                    if (dir.Length == 0) continue;
                    try
                    {
                        string candidate = Path.Combine(dir, "node.exe");
                        if (File.Exists(candidate)) return candidate;
                    }
                    catch { /* 非法 PATH 项忽略 */ }
                }
            }
            return null;
        }

        private static bool IsOurServer(string baseUrl)
        {
            if (string.IsNullOrEmpty(baseUrl)) return false;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(baseUrl + "api/auth/status");
                req.Method = "GET";
                req.Timeout = 900;
                req.ReadWriteTimeout = 900;
                req.Proxy = null;
                req.KeepAlive = false;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string text = reader.ReadToEnd();
                    return resp.StatusCode == HttpStatusCode.OK
                        && text.IndexOf("\"required\"", StringComparison.Ordinal) >= 0
                        && text.IndexOf("\"loggedIn\"", StringComparison.Ordinal) >= 0;
                }
            }
            catch
            {
                return false;
            }
        }

        // ------------------------------------------------------------ 日志

        private void PrepareLogFile()
        {
            try
            {
                string dataDir = GetDataDir();
                Directory.CreateDirectory(dataDir);
                _logPath = Path.Combine(dataDir, "desktop.log");
                FileInfo fi = new FileInfo(_logPath);
                if (fi.Exists && fi.Length > 1024 * 1024)
                {
                    try { fi.Delete(); } catch { }
                }
            }
            catch
            {
                _logPath = null;
            }
        }

        private void Log(string line)
        {
            if (string.IsNullOrEmpty(_logPath)) return;
            try
            {
                lock (_logLock)
                {
                    File.AppendAllText(
                        _logPath,
                        DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + line + Environment.NewLine,
                        Encoding.UTF8);
                }
            }
            catch { /* 日志失败不影响功能 */ }
        }

        private string TailLog(int maxChars)
        {
            try
            {
                if (string.IsNullOrEmpty(_logPath) || !File.Exists(_logPath)) return "";
                string text = File.ReadAllText(_logPath, Encoding.UTF8);
                if (text.Length <= maxChars) return text;
                return "…" + text.Substring(text.Length - maxChars);
            }
            catch
            {
                return "";
            }
        }
    }
}
