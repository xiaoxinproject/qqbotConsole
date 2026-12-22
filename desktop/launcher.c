/*
 * QQBotLauncher.exe — Windows 原生 GUI 启动器 (零外部依赖)
 *
 * 替代旧的 start.bat：
 *   1. 若已编译原生 WebView2 窗口宿主 desktop\output\QQBotConsole.exe，优先直接拉起；
 *   2. 否则检查本机 Node.js 环境（找不到时弹出友好提示框）；
 *   3. 若尚未安装 node_modules，自动打开终端执行 npm install 并在完成后启动；
 *   4. 否则隐藏控制台窗口直接启动 node src/index.mjs --open（日志写入 data\launcher.log）。
 */
#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <stdio.h>
#include <wchar.h>

static BOOL file_exists(const wchar_t *path) {
    DWORD attr = GetFileAttributesW(path);
    return attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY);
}

static BOOL dir_exists(const wchar_t *path) {
    DWORD attr = GetFileAttributesW(path);
    return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY);
}

static BOOL command_exists(const wchar_t *exe_name) {
    wchar_t found[MAX_PATH];
    return SearchPathW(NULL, exe_name, NULL, MAX_PATH, found, NULL) > 0;
}

static BOOL launch_process(wchar_t *cmdline, const wchar_t *cwd, DWORD flags, const wchar_t *log_path) {
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    HANDLE hLog = INVALID_HANDLE_VALUE;
    SECURITY_ATTRIBUTES sa;

    ZeroMemory(&si, sizeof(si));
    ZeroMemory(&pi, sizeof(pi));
    si.cb = sizeof(si);

    if (log_path != NULL && (flags & CREATE_NO_WINDOW)) {
        sa.nLength = sizeof(sa);
        sa.lpSecurityDescriptor = NULL;
        sa.bInheritHandle = TRUE;
        hLog = CreateFileW(
            log_path,
            FILE_APPEND_DATA,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            &sa,
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_NORMAL,
            NULL
        );
        if (hLog != INVALID_HANDLE_VALUE) {
            si.dwFlags |= STARTF_USESTDHANDLES;
            si.hStdOutput = hLog;
            si.hStdError = hLog;
            si.hStdInput = INVALID_HANDLE_VALUE;
        }
    }

    BOOL ok = CreateProcessW(
        NULL,
        cmdline,
        NULL,
        NULL,
        hLog != INVALID_HANDLE_VALUE ? TRUE : FALSE,
        flags,
        NULL,
        cwd,
        &si,
        &pi
    );

    if (hLog != INVALID_HANDLE_VALUE) {
        CloseHandle(hLog);
    }
    if (ok) {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    }
    return ok;
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE hPrev, LPWSTR lpCmdLine, int nShowCmd) {
    (void)hInst; (void)hPrev; (void)lpCmdLine; (void)nShowCmd;

    wchar_t exePath[MAX_PATH];
    if (!GetModuleFileNameW(NULL, exePath, MAX_PATH)) {
        MessageBoxW(NULL, L"无法获取启动器所在目录。", L"QQ 机器人控制台", MB_ICONERROR | MB_OK);
        return 1;
    }

    wchar_t rootDir[MAX_PATH];
    wcsncpy(rootDir, exePath, MAX_PATH - 1);
    rootDir[MAX_PATH - 1] = L'\0';
    wchar_t *lastSlash = wcsrchr(rootDir, L'\\');
    if (lastSlash) *lastSlash = L'\0';
    SetCurrentDirectoryW(rootDir);

    /* 1. 优先启动已编译的 WebView2 桌面宿主 */
    wchar_t desktopExe[MAX_PATH];
    _snwprintf(desktopExe, MAX_PATH, L"%s\\desktop\\output\\QQBotConsole.exe", rootDir);
    if (file_exists(desktopExe)) {
        wchar_t desktopDir[MAX_PATH];
        _snwprintf(desktopDir, MAX_PATH, L"%s\\desktop\\output", rootDir);
        ShellExecuteW(NULL, L"open", desktopExe, NULL, desktopDir, SW_SHOWNORMAL);
        return 0;
    }

    /* 2. 检查 Node.js 环境 */
    if (!command_exists(L"node.exe")) {
        MessageBoxW(
            NULL,
            L"未检测到 Node.js 环境（node.exe）。\n\n"
            L"请先安装 Node.js 20 或更高版本（https://nodejs.org/），\n"
            L"安装完成后重新双击 QQBotLauncher.exe 即可启动。",
            L"QQ 机器人控制台",
            MB_ICONWARNING | MB_OK
        );
        return 1;
    }

    /* 3. 首次运行未安装依赖时，自动弹出终端执行 npm install 后启动 */
    wchar_t nodeModules[MAX_PATH];
    _snwprintf(nodeModules, MAX_PATH, L"%s\\node_modules", rootDir);
    if (!dir_exists(nodeModules)) {
        int res = MessageBoxW(
            NULL,
            L"检测到尚未安装运行依赖（node_modules）。\n\n"
            L"是否现在自动执行 npm install 并在完成后启动控制台？",
            L"QQ 机器人控制台 · 首次运行",
            MB_ICONQUESTION | MB_YESNO
        );
        if (res != IDYES) return 0;

        wchar_t installCmd[1024];
        _snwprintf(
            installCmd,
            1024,
            L"cmd.exe /k \"cd /d \"%s\" && echo [QQBot Console] 正在安装依赖... && npm install && node src/index.mjs --open\"",
            rootDir
        );
        if (!launch_process(installCmd, rootDir, CREATE_NEW_CONSOLE, NULL)) {
            MessageBoxW(NULL, L"无法打开终端执行 npm install。", L"QQ 机器人控制台", MB_ICONERROR | MB_OK);
            return 1;
        }
        return 0;
    }

    /* 4. 正常运行：隐藏控制台窗口启动后端并自动打开浏览器 */
    wchar_t dataDir[MAX_PATH];
    wchar_t logPath[MAX_PATH];
    _snwprintf(dataDir, MAX_PATH, L"%s\\data", rootDir);
    CreateDirectoryW(dataDir, NULL);
    _snwprintf(logPath, MAX_PATH, L"%s\\data\\launcher.log", rootDir);

    wchar_t entryScript[MAX_PATH];
    _snwprintf(entryScript, MAX_PATH, L"%s\\src\\index.mjs", rootDir);
    if (!file_exists(entryScript)) {
        MessageBoxW(NULL, L"找不到入口文件 src\\index.mjs，请确认启动器位于程序根目录。", L"QQ 机器人控制台", MB_ICONERROR | MB_OK);
        return 1;
    }

    wchar_t cmd[1024];
    _snwprintf(cmd, 1024, L"node.exe \"%s\" --open", entryScript);
    if (!launch_process(cmd, rootDir, CREATE_NO_WINDOW, logPath)) {
        MessageBoxW(
            NULL,
            L"启动 Node 后端失败，请确认 Node.js 20+ 可用，或查看 data\\launcher.log。",
            L"QQ 机器人控制台",
            MB_ICONERROR | MB_OK
        );
        return 1;
    }

    return 0;
}
