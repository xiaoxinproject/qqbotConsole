// QQBotLauncher.exe —— Windows 原生启动器（替代 start.bat）
// 使用 Windows 自带 .NET Framework 4.x csc.exe 编译（零外部 SDK 依赖）。
// 注意：csc 4.x 使用 C# 5 编译器，刻意不使用 C# 6+ 语法。

using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

namespace QQBotLauncherApp
{
    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            string rootDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            Directory.SetCurrentDirectory(rootDir);

            // 1. 若已编译原生 WebView2 桌面宿主，优先直接启动
            string desktopExe = Path.Combine(rootDir, "desktop", "output", "QQBotConsole.exe");
            if (File.Exists(desktopExe))
            {
                ProcessStartInfo dsi = new ProcessStartInfo();
                dsi.FileName = desktopExe;
                dsi.WorkingDirectory = Path.GetDirectoryName(desktopExe);
                dsi.UseShellExecute = true;
                Process.Start(dsi);
                return;
            }

            // 2. 检测 Node.js 是否安装
            if (string.IsNullOrEmpty(FindNodeExe()))
            {
                MessageBox.Show(
                    "未检测到 Node.js 环境（node.exe）。\n\n请先安装 Node.js 20 或更高版本：\nhttps://nodejs.org/\n\n安装完成后重新双击 QQBotLauncher.exe 即可启动。",
                    "QQ 机器人控制台",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
                return;
            }

            // 3. 首次运行未安装依赖时自动弹出终端执行 npm install 并启动
            string nodeModules = Path.Combine(rootDir, "node_modules");
            if (!Directory.Exists(nodeModules))
            {
                DialogResult dr = MessageBox.Show(
                    "检测到尚未安装运行依赖（node_modules）。\n\n是否现在自动执行 npm install 并在完成后启动控制台？",
                    "QQ 机器人控制台 · 首次运行",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question);
                if (dr != DialogResult.Yes) return;

                ProcessStartInfo psiInstall = new ProcessStartInfo();
                psiInstall.FileName = "cmd.exe";
                psiInstall.Arguments = "/k \"cd /d \"" + rootDir + "\" && echo [QQBot Console] 正在安装依赖... && npm install && node src/index.mjs --open\"";
                psiInstall.WorkingDirectory = rootDir;
                psiInstall.UseShellExecute = true;
                Process.Start(psiInstall);
                return;
            }

            // 4. 正常运行：隐藏控制台窗口启动后端并自动打开浏览器
            string entryScript = Path.Combine(rootDir, "src", "index.mjs");
            if (!File.Exists(entryScript))
            {
                MessageBox.Show(
                    "找不到入口文件 src\\index.mjs，请确认启动器位于程序根目录。",
                    "QQ 机器人控制台",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                return;
            }

            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = "node.exe";
                psi.Arguments = "\"" + entryScript + "\" --open";
                psi.WorkingDirectory = rootDir;
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "启动 Node 后端失败：\n" + ex.Message,
                    "QQ 机器人控制台",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }
        }

        private static string FindNodeExe()
        {
            string envPath = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] parts = envPath.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 0; i < parts.Length; i++)
            {
                try
                {
                    string candidate = Path.Combine(parts[i].Trim(), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
            return null;
        }
    }
}
