using System;
using System.IO;
using System.Linq;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Management;
using System.Net.NetworkInformation;
using System.Security.Principal;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace ScreenSh.Windows
{
    static class Platform
    {
        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        struct FrameMargins { public int Left, Right, Top, Bottom; }
        [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
        static extern int DwmExtendFrameIntoClientArea(IntPtr window, ref FrameMargins margins);
        [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
        [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
        static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        struct WinRect { public int Left, Top, Right, Bottom; }
        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        struct MonitorInfoEx
        {
            public int Size;
            public WinRect Monitor;
            public WinRect Work;
            public uint Flags;
            [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.ByValTStr, SizeConst = 32)]
            public string DeviceName;
        }
        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        struct DisplayDeviceW
        {
            public int cb;
            [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.ByValTStr, SizeConst = 32)]
            public string DeviceName;
            [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.ByValTStr, SizeConst = 128)]
            public string DeviceString;
            public uint StateFlags;
            [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.ByValTStr, SizeConst = 128)]
            public string DeviceID;
            [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.ByValTStr, SizeConst = 128)]
            public string DeviceKey;
        }
        delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, IntPtr lprcMonitor, IntPtr dwData);
        delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MonitorInfoEx lpmi);
        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        static extern bool EnumDisplayDevicesW(string lpDevice, uint iDevNum, ref DisplayDeviceW lpDisplayDevice, uint dwFlags);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool IsWindow(IntPtr hWnd);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool IsWindowVisible(IntPtr hWnd);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool IsIconic(IntPtr hWnd);
        [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
        static extern IntPtr GetWindowLongPtrW(IntPtr hWnd, int nIndex);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool GetWindowDisplayAffinity(IntPtr hWnd, out uint dwAffinity);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool GetWindowRect(IntPtr hWnd, out WinRect lpRect);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool IsHungAppWindow(IntPtr hWnd);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, SetLastError = true)]
        static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        static extern int GetWindowTextW(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);
        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        static extern int GetClassNameW(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);
        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        static extern IntPtr FindWindowExW(IntPtr hwndParent, IntPtr hwndChildAfter, string lpszClass, string lpszWindow);
        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        struct ProcessEntry32W
        {
            public uint dwSize;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExeFile;
        }
        [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
        [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, SetLastError = true)]
        static extern bool Process32FirstW(IntPtr hSnapshot, ref ProcessEntry32W lppe);
        [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, SetLastError = true)]
        static extern bool Process32NextW(IntPtr hSnapshot, ref ProcessEntry32W lppe);
        [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
        [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, SetLastError = true)]
        static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, System.Text.StringBuilder lpExeName, ref uint lpdwSize);
        [System.Runtime.InteropServices.DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr hObject);
        static bool dpiInitialized;
        static readonly HashSet<string> IgnoredWindowClasses = new HashSet<string>(StringComparer.Ordinal)
        {
            "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd",
            "Windows.UI.Core.CoreWindow", "XamlExplorerHostIslandWindow",
            "MultitaskingViewFrame", "ForegroundStaging", "MSCTFIME UI", "IME"
        };
        static readonly HashSet<string> IgnoredUntitledExes = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "explorer.exe", "SearchHost.exe", "StartMenuExperienceHost.exe",
            "ShellExperienceHost.exe", "TextInputHost.exe", "LockApp.exe",
            "SystemSettings.exe", "Widgets.exe", "CrossDeviceResume.exe", "ApplicationFrameHost.exe"
        };
        static Dictionary<uint, string> SnapshotProcessExeNames()
        {
            var map = new Dictionary<uint, string>();
            IntPtr snap = CreateToolhelp32Snapshot(2, 0);
            if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return map;
            try
            {
                var pe = new ProcessEntry32W { dwSize = (uint)System.Runtime.InteropServices.Marshal.SizeOf(typeof(ProcessEntry32W)) };
                if (Process32FirstW(snap, ref pe))
                {
                    do
                    {
                        if (pe.th32ProcessID != 0 && !String.IsNullOrEmpty(pe.szExeFile))
                            map[pe.th32ProcessID] = pe.szExeFile;
                    } while (Process32NextW(snap, ref pe));
                }
            }
            finally { CloseHandle(snap); }
            return map;
        }
        static string EscapeObsPart(string s)
        {
            var sb = new System.Text.StringBuilder(s.Length + 4);
            foreach (char c in s)
            {
                if (c == ':') sb.Append("#3A");
                else if (c == '#') sb.Append("#22");
                else sb.Append(c);
            }
            return sb.ToString();
        }
        static bool IsCapturableWindow(IntPtr hwnd, out long exStyle)
        {
            exStyle = 0;
            if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || !IsWindowVisible(hwnd)) return false;
            long style = GetWindowLongPtrW(hwnd, -16).ToInt64();
            if ((style & 0x40000000L) != 0) return false; // WS_CHILD
            exStyle = GetWindowLongPtrW(hwnd, -20).ToInt64();
            if ((exStyle & 0x00000080L) != 0 && (exStyle & 0x00040000L) == 0) return false; // WS_EX_TOOLWINDOW && !WS_EX_APPWINDOW
            int cloaked;
            if (DwmGetWindowAttribute(hwnd, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0) return false;
            if (!IsIconic(hwnd))
            {
                WinRect r;
                if (!GetWindowRect(hwnd, out r) || (r.Right - r.Left) < 16 || (r.Bottom - r.Top) < 16) return false;
            }
            return true;
        }
        internal static List<Dictionary<string, object>> ListSources()
        {
            if (!dpiInitialized)
            {
                dpiInitialized = true;
                try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
                catch { try { SetProcessDPIAware(); } catch { } }
            }
            var result = new List<Dictionary<string, object>>();
            int monitorIndex = 0;
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (hMon, hdc, lprc, data) =>
            {
                var mi = new MonitorInfoEx { Size = System.Runtime.InteropServices.Marshal.SizeOf(typeof(MonitorInfoEx)) };
                if (!GetMonitorInfoW(hMon, ref mi)) return true;
                var dd = new DisplayDeviceW { cb = System.Runtime.InteropServices.Marshal.SizeOf(typeof(DisplayDeviceW)) };
                string monitorId = "";
                string friendlyName = "";
                if (EnumDisplayDevicesW(mi.DeviceName, 0, ref dd, 1))
                {
                    monitorId = dd.DeviceID ?? "";
                    friendlyName = dd.DeviceString ?? "";
                }
                if (String.IsNullOrEmpty(monitorId)) monitorId = mi.DeviceName ?? "";
                if (String.IsNullOrEmpty(friendlyName)) friendlyName = "显示器 " + (monitorIndex + 1);
                result.Add(Common.Obj(
                    "id", monitorId,
                    "type", "screen",
                    "name", friendlyName,
                    "x", mi.Monitor.Left,
                    "y", mi.Monitor.Top,
                    "width", mi.Monitor.Right - mi.Monitor.Left,
                    "height", mi.Monitor.Bottom - mi.Monitor.Top));
                monitorIndex++;
                return true;
            }, IntPtr.Zero);

            uint selfPid = (uint)Process.GetCurrentProcess().Id;
            var procExeMap = SnapshotProcessExeNames();
            var titleBuf = new System.Text.StringBuilder(1024);
            var clsBuf = new System.Text.StringBuilder(256);
            var pathBuf = new System.Text.StringBuilder(1024);
            EnumWindows((hwnd, lParam) =>
            {
                long exStyle;
                if (!IsCapturableWindow(hwnd, out exStyle)) return true;
                clsBuf.Length = 0;
                GetClassNameW(hwnd, clsBuf, clsBuf.Capacity);
                string cls = clsBuf.ToString();
                if (String.IsNullOrEmpty(cls) || IgnoredWindowClasses.Contains(cls)) return true;

                uint pid;
                if (cls == "ApplicationFrameWindow")
                {
                    IntPtr core = FindWindowExW(hwnd, IntPtr.Zero, "Windows.UI.Core.CoreWindow", null);
                    if (core == IntPtr.Zero) return true;
                    GetWindowThreadProcessId(core, out pid);
                }
                else GetWindowThreadProcessId(hwnd, out pid);
                if (pid == 0 || pid == selfPid) return true;

                string exeName = "";
                IntPtr proc = OpenProcess(0x1000, false, pid);
                if (proc != IntPtr.Zero)
                {
                    try
                    {
                        pathBuf.Length = 0;
                        uint sz = (uint)pathBuf.Capacity;
                        if (QueryFullProcessImageNameW(proc, 0, pathBuf, ref sz) && sz > 0)
                            exeName = Path.GetFileName(pathBuf.ToString(0, (int)sz));
                    }
                    finally { CloseHandle(proc); }
                }
                if (String.IsNullOrEmpty(exeName)) procExeMap.TryGetValue(pid, out exeName);
                if (String.IsNullOrEmpty(exeName)) exeName = "unknown.exe";

                titleBuf.Length = 0;
                int titleLen = GetWindowTextW(hwnd, titleBuf, titleBuf.Capacity);
                if (titleLen <= 0)
                {
                    if (GetWindow(hwnd, 4) != IntPtr.Zero || (exStyle & 0x08000020L) != 0 || IgnoredUntitledExes.Contains(exeName))
                        return true;
                }
                string title = titleLen > 0 ? titleBuf.ToString(0, titleLen) : "";
                string displayTitle = titleLen > 0 ? title : Path.GetFileNameWithoutExtension(exeName);
                string obsId = EscapeObsPart(title) + ":" + EscapeObsPart(cls) + ":" + EscapeObsPart(exeName);
                result.Add(Common.Obj(
                    "id", obsId,
                    "type", "window",
                    "name", "[" + exeName + "]: " + displayTitle,
                    "hwnd", hwnd.ToInt64()));
                return true;
            }, IntPtr.Zero);
            return result;
        }
        static System.Drawing.Imaging.ImageCodecInfo jpegCodec;
        static System.Drawing.Imaging.ImageCodecInfo GetJpegCodec()
        {
            if (jpegCodec != null) return jpegCodec;
            foreach (var c in System.Drawing.Imaging.ImageCodecInfo.GetImageEncoders())
                if (c.MimeType == "image/jpeg") { jpegCodec = c; break; }
            return jpegCodec;
        }
        static string EncodeThumbnailJpeg(System.Drawing.Bitmap source, int srcW, int srcH)
        {
            double scale = Math.Min(1.0, Math.Min(320.0 / Math.Max(1, srcW), 180.0 / Math.Max(1, srcH)));
            int tw = Math.Max(1, (int)Math.Round(srcW * scale));
            int th = Math.Max(1, (int)Math.Round(srcH * scale));
            using (var thumb = new System.Drawing.Bitmap(tw, th, System.Drawing.Imaging.PixelFormat.Format24bppRgb))
            using (var g = System.Drawing.Graphics.FromImage(thumb))
            using (var ms = new MemoryStream(8192))
            {
                g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Bilinear;
                g.DrawImage(source, 0, 0, tw, th);
                var codec = GetJpegCodec();
                if (codec != null)
                {
                    using (var ep = new System.Drawing.Imaging.EncoderParameters(1))
                    {
                        ep.Param[0] = new System.Drawing.Imaging.EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 75L);
                        thumb.Save(ms, codec, ep);
                    }
                }
                else thumb.Save(ms, System.Drawing.Imaging.ImageFormat.Jpeg);
                return "data:image/jpeg;base64," + Convert.ToBase64String(ms.GetBuffer(), 0, (int)ms.Length);
            }
        }
        static string CaptureWindowThumbnail(IntPtr hwnd)
        {
            try
            {
                if (hwnd == IntPtr.Zero || !IsWindowVisible(hwnd) || IsIconic(hwnd) || IsHungAppWindow(hwnd)) return null;
                IntPtr liveness;
                if (SendMessageTimeoutW(hwnd, 0, IntPtr.Zero, IntPtr.Zero, 0x0002, 60, out liveness) == IntPtr.Zero &&
                    System.Runtime.InteropServices.Marshal.GetLastWin32Error() == 1460) return null;
                WinRect r;
                if (!GetWindowRect(hwnd, out r)) return null;
                int w = r.Right - r.Left, h = r.Bottom - r.Top;
                if (w < 16 || h < 16 || w > 16384 || h > 16384) return null;
                using (var full = new System.Drawing.Bitmap(w, h, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
                {
                    bool ok;
                    using (var gf = System.Drawing.Graphics.FromImage(full))
                    {
                        IntPtr hdc = gf.GetHdc();
                        try { ok = PrintWindow(hwnd, hdc, 2); }
                        finally { gf.ReleaseHdc(hdc); }
                    }
                    if (!ok) return null;
                    return EncodeThumbnailJpeg(full, w, h);
                }
            }
            catch { return null; }
        }
        static string CaptureScreenThumbnail(int x, int y, int w, int h)
        {
            try
            {
                if (w < 16 || h < 16) return null;
                using (var full = new System.Drawing.Bitmap(w, h, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
                {
                    using (var gf = System.Drawing.Graphics.FromImage(full))
                        gf.CopyFromScreen(x, y, 0, 0, new System.Drawing.Size(w, h), System.Drawing.CopyPixelOperation.SourceCopy);
                    return EncodeThumbnailJpeg(full, w, h);
                }
            }
            catch { return null; }
        }
        internal static void WarmupSources()
        {
            ListSources();
            using (var bmp = new System.Drawing.Bitmap(16, 16, System.Drawing.Imaging.PixelFormat.Format24bppRgb))
                EncodeThumbnailJpeg(bmp, 16, 16);
        }
        internal static List<Dictionary<string, object>> CapturePreviews(string kind)
        {
            var items = ListSources().Where(s => Common.S(s, "type") == kind).ToList();
            if (kind == "screen")
            {
                foreach (var item in items)
                {
                    string thumb = CaptureScreenThumbnail((int)Common.N(item, "x"), (int)Common.N(item, "y"), (int)Common.N(item, "width"), (int)Common.N(item, "height"));
                    if (!String.IsNullOrEmpty(thumb)) item["thumbnail"] = thumb;
                }
                return items;
            }
            var thumbs = new string[items.Count];
            var work = System.Threading.Tasks.Task.Run(() =>
            {
                System.Threading.Tasks.Parallel.For(0, items.Count, new System.Threading.Tasks.ParallelOptions { MaxDegreeOfParallelism = 4 }, i =>
                {
                    thumbs[i] = CaptureWindowThumbnail(new IntPtr(Common.N(items[i], "hwnd")));
                });
            });
            work.Wait(600);
            for (int i = 0; i < items.Count; i++)
                if (!String.IsNullOrEmpty(thumbs[i])) items[i]["thumbnail"] = thumbs[i];
            return items;
        }
        internal static object WindowFrame(string handle, int owner, bool rounded)
        {
            var window = new IntPtr(Int64.Parse(handle));
            uint actualOwner;
            if (GetWindowThreadProcessId(window, out actualOwner) == 0 || actualOwner != owner)
                throw new ArgumentException("Invalid window owner");
            // Electron 29 loses these DWM attributes across native maximize/restore.
            var margins = new FrameMargins { Left = -1, Right = -1, Top = -1, Bottom = -1 };
            System.Runtime.InteropServices.Marshal.ThrowExceptionForHR(DwmExtendFrameIntoClientArea(window, ref margins));
            int corner = rounded ? 2 : 1, backdrop = 3;
            System.Runtime.InteropServices.Marshal.ThrowExceptionForHR(DwmSetWindowAttribute(window, 33, ref corner, sizeof(int)));
            System.Runtime.InteropServices.Marshal.ThrowExceptionForHR(DwmSetWindowAttribute(window, 38, ref backdrop, sizeof(int)));
            System.Runtime.InteropServices.Marshal.ThrowExceptionForHR(DwmGetWindowAttribute(window, 33, out corner, sizeof(int)));
            System.Runtime.InteropServices.Marshal.ThrowExceptionForHR(DwmGetWindowAttribute(window, 38, out backdrop, sizeof(int)));
            return new { corner = corner, backdrop = backdrop };
        }
        static object Get(ManagementObject row, string name)
        {
            return row.Properties[name] == null ? null : row[name];
        }
        static List<ManagementObject> Query(string text)
        {
            using (var search = new ManagementObjectSearcher("root\\StandardCimv2", text))
                return search.Get().Cast<ManagementObject>().ToList();
        }
        // electron-builder's per-machine NSIS key for com.screensh.app.
        const string InstallId = "0dceff48-137b-5d0c-89c8-5c11b0ac8620";
        const string UninstallKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\" + InstallId;
        internal static void SyncInstalledVersion(string version)
        {
            string root = Path.GetDirectoryName(Path.GetDirectoryName(Common.Self));
            string exe = Path.Combine(root, "ScreenSh.exe");
            if (!File.Exists(exe) || !File.Exists(Path.Combine(root, "Uninstall ScreenSh.exe"))) return;
            var info = FileVersionInfo.GetVersionInfo(exe);
            if (info.ProductName != "ScreenSh" || version != String.Format("{0}.{1}.{2}", info.ProductMajorPart, info.ProductMinorPart, info.ProductBuildPart))
                throw new IOException("Installed Nook version does not match");
            using (var key = Registry.LocalMachine.OpenSubKey(UninstallKey, true))
                if (key == null || !UpdateUninstallEntry(key, root, version)) return;
            // Block and ZIP updates bypass NSIS's shortcut rename. Keep the old
            // uninstaller in sync: it reads ShortcutName when removing links.
            using (var key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\" + InstallId, true))
                if (key != null) MigrateShortcuts(key, root,
                    Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms),
                    Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory));
        }
        internal static bool UpdateUninstallEntry(RegistryKey key, string root, string version)
        {
            string command = Common.Quote(Path.Combine(root, "Uninstall ScreenSh.exe")) + " /allusers";
            if (!Common.CI.Equals(command, key.GetValue("UninstallString") as string)) return false;
            string name = "Nook " + version;
            if (key.GetValue("DisplayName") as string != name) key.SetValue("DisplayName", name);
            if (key.GetValue("DisplayVersion") as string != version) key.SetValue("DisplayVersion", version);
            return true;
        }
        internal static void MigrateShortcuts(RegistryKey key, string root, params string[] folders)
        {
            if (!Common.CI.Equals(root, key.GetValue("InstallLocation") as string)) return;
            string oldName = key.GetValue("ShortcutName") as string;
            if (!String.IsNullOrEmpty(oldName) && oldName != "ScreenSh") return;
            if (folders.Any(String.IsNullOrEmpty)) return;
            string exe = Path.Combine(root, "ScreenSh.exe");
            var links = folders.Select(folder => new {
                Old = Path.Combine(folder, "ScreenSh.lnk"), New = Path.Combine(folder, "Nook.lnk")
            }).ToArray();
            // The uninstaller uses a single name for both locations. Check for
            // conflicts before moving either link, and never claim a foreign link.
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            foreach (var link in links)
                if (File.Exists(link.New) && !Common.CI.Equals(exe, (string)shell.CreateShortcut(link.New).TargetPath)) return;
            foreach (var link in links)
            {
                if (!File.Exists(link.Old) || !Common.CI.Equals(exe, (string)shell.CreateShortcut(link.Old).TargetPath)) continue;
                if (File.Exists(link.New)) File.Delete(link.Old);
                else File.Move(link.Old, link.New);
            }
            key.SetValue("ShortcutName", "Nook");
        }
        internal static object Ipv6(bool enable)
        {
            bool blocked = false;
            using (var key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\Tcpip6\Parameters"))
            {
                if (key != null)
                    blocked = (Convert.ToInt64(key.GetValue("DisabledComponents", 0)) & 0x10) != 0;
            }
            var nics = NetworkInterface.GetAllNetworkInterfaces();
            var physical = Query("SELECT * FROM MSFT_NetAdapter WHERE HardwareInterface=True").Where(a => nics.Any(n => n.OperationalStatus == OperationalStatus.Up && String.Equals(n.Id.Trim('{', '}'), Convert.ToString(Get(a, "InterfaceGuid")).Trim('{', '}'), StringComparison.OrdinalIgnoreCase))).ToList();
            var routed = physical.Where(a => nics.Any(n => Common.CI.Equals(n.Name, Convert.ToString(Get(a, "Name"))) && n.GetIPProperties().GatewayAddresses.Any(g => !g.Address.Equals(System.Net.IPAddress.Any) && !g.Address.Equals(System.Net.IPAddress.IPv6Any)))).ToList();
            if (routed.Count > 0)
                physical = routed;
            var bindings = Query("SELECT * FROM MSFT_NetAdapterBindingSettingData WHERE ComponentID='ms_tcpip6'");
            var results = new List<object>();
            var failures = new List<object>();
            bool changedAny = false;
            foreach (var a in physical)
            {
                string name = Convert.ToString(Get(a, "Name")), description = Convert.ToString(Get(a, "InterfaceDescription"));
                var binding = bindings.FirstOrDefault(b => Common.CI.Equals(Convert.ToString(Get(b, "Name")), name) || Common.CI.Equals(Convert.ToString(Get(b, "InterfaceDescription")), description));
                bool changed = false, enabled = binding != null && Convert.ToBoolean(Get(binding, "Enabled"));
                if (enable && !blocked && !enabled && binding != null)
                    try
                    {
                        var output = binding.InvokeMethod("Enable", binding.GetMethodParameters("Enable"), null);
                        if (Convert.ToUInt32(output["ReturnValue"]) != 0)
                            throw new IOException("Windows rejected IPv6 binding change");
                        binding.Get();
                        enabled = Convert.ToBoolean(Get(binding, "Enabled"));
                        changed = enabled;
                        changedAny |= changed;
                    }
                    catch (Exception e) { failures.Add(Common.Obj("name", name, "error", e.Message)); }
                results.Add(Common.Obj("name", name, "enabled", enabled, "changed", changed));
            }
            string[] addresses = new string[0];
            for (int i = 0; i < (changedAny ? 20 : 1); i++)
            {
                addresses = NetworkInterface.GetAllNetworkInterfaces().Where(n => physical.Any(a => Common.CI.Equals(n.Name, Convert.ToString(Get(a, "Name"))))).SelectMany(n => n.GetIPProperties().UnicastAddresses).Where(a => a.Address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6 && (a.Address.ToString().StartsWith("2") || a.Address.ToString().StartsWith("3")) && a.DuplicateAddressDetectionState == DuplicateAddressDetectionState.Preferred).Select(a => a.Address.ToString()).ToArray();
                if (addresses.Length > 0)
                    break;
                if (changedAny)
                    System.Threading.Thread.Sleep(500);
            }
            foreach (var a in physical)
                a.Dispose();
            foreach (var b in bindings)
                b.Dispose();
            return Common.Obj("policyBlocked", blocked, "adapters", results, "addresses", addresses, "failures", failures);
        }
        internal static bool Login(string mode, string exe, string arguments, string directory)
        {
            if (mode != "get" && mode != "enable" && mode != "disable")
                throw new ArgumentException("Invalid startup operation");
            var identity = WindowsIdentity.GetCurrent();
            string name = "ScreenSh-" + identity.User.Value;
            dynamic service = Activator.CreateInstance(Type.GetTypeFromProgID("Schedule.Service"));
            service.Connect();
            dynamic folder = service.GetFolder("\\");
            if (mode == "enable")
            {
                if (!Path.IsPathRooted(exe) || !Path.IsPathRooted(directory))
                    throw new ArgumentException("Startup paths must be absolute");
                dynamic task = service.NewTask(0);
                task.RegistrationInfo.Description = "Nook";
                task.Principal.UserId = identity.Name;
                task.Principal.LogonType = 3;
                task.Principal.RunLevel = 1;
                task.Settings.AllowDemandStart = true;
                task.Settings.DisallowStartIfOnBatteries = false;
                task.Settings.StopIfGoingOnBatteries = false;
                task.Settings.ExecutionTimeLimit = "PT0S";
                task.Settings.MultipleInstances = 2;
                task.Settings.StartWhenAvailable = true;
                dynamic trigger = task.Triggers.Create(9);
                trigger.UserId = identity.Name;
                trigger.Enabled = true;
                dynamic action = task.Actions.Create(0);
                action.Path = exe;
                action.Arguments = arguments;
                action.WorkingDirectory = directory;
                folder.RegisterTaskDefinition(name, task, 6, identity.Name, null, 3, null);
            }
            dynamic existing = null;
            try
            {
                existing = folder.GetTask(name);
            }
            catch (Exception e) { if (e.HResult != unchecked((int)0x80070002) && e.HResult != unchecked((int)0x80070003)) throw; }
            if (mode == "disable" && existing != null)
            {
                folder.DeleteTask(name, 0);
                return false;
            }
            return existing != null && existing.Enabled;
        }
        static HashSet<string> Interfaces()
        {
            var result = new HashSet<string>(Common.CI);
            // The CIM provider includes hidden/disabled adapters. Their rules
            // must remain protected even when IP Helper omits the interface.
            foreach (var adapter in Query("SELECT Name, InterfaceGuid FROM MSFT_NetAdapter"))
            {
                using (adapter)
                {
                    string name = Convert.ToString(Get(adapter, "Name"));
                    string id = Convert.ToString(Get(adapter, "InterfaceGuid"));
                    if (name != "") result.Add(name);
                    if (id != "") { result.Add(id); result.Add(id.Trim('{', '}')); result.Add("{" + id.Trim('{', '}') + "}"); }
                }
            }
            foreach (var n in NetworkInterface.GetAllNetworkInterfaces())
            {
                result.Add(n.Name);
                result.Add(n.Id);
                result.Add(n.Id.Trim('{', '}'));
                result.Add("{" + n.Id.Trim('{', '}') + "}");
            }
            if (result.Count == 0)
                throw new IOException("Cannot inspect adapters safely");
            return result;
        }
        internal static List<Dictionary<string, object>> SelectFirewall(IEnumerable<Dictionary<string, object>> rules, HashSet<string> present, string iface, bool legacy)
        {
            var all = rules.ToList();
            var selected = new List<Dictionary<string, object>>();
            foreach (var rule in all)
            {
                string name = Common.S(rule, "name");
                var match = Regex.Match(name, @"^EasyTier (?<adapter>et_[a-zA-Z0-9_]+|ScreenSh-[a-f0-9]{16}) - (?<proto>TCP|UDP|ICMP|ALL) Protocol \((?<direction>Inbound|Outbound)\)$");
                if (!match.Success)
                    continue;
                string adapter = match.Groups["adapter"].Value;
                int protocol = new Dictionary<string, int> { { "TCP", 6 }, { "UDP", 17 }, { "ICMP", 1 }, { "ALL", 256 } }[match.Groups["proto"].Value], direction = match.Groups["direction"].Value == "Inbound" ? 1 : 2;
                var interfaces = ((IEnumerable)rule["interfaces"]).Cast<object>().ToArray();
                if ((legacy ? !adapter.StartsWith("et_") : adapter != iface) || Common.S(rule, "group") != "EasyTier" || Common.S(rule, "app") != "" || Common.N(rule, "action") != 1 || Common.N(rule, "protocol") != protocol || Common.N(rule, "direction") != direction || interfaces.Length != 1)
                    continue;
                string bound = Convert.ToString(interfaces[0]);
                if (bound != adapter && !Regex.IsMatch(bound, @"^\{[a-fA-F0-9-]{36}\}$"))
                    continue;
                if (present.Contains(adapter) || present.Contains(bound) || all.Count(r => Common.CI.Equals(Common.S(r, "name"), name)) != 1)
                    continue;
                selected.Add(Common.Obj("name", name, "adapter", adapter, "interface", bound));
            }
            return selected;
        }
        static Dictionary<string, object> Rule(dynamic r)
        {
            object interfaces = r.Interfaces;
            var list = new List<object>();
            if (interfaces is Array)
                foreach (object v in (Array)interfaces)
                    list.Add(v);
            return Common.Obj("name", (string)r.Name, "group", (string)r.Grouping, "app", (string)r.ApplicationName, "action", (int)r.Action, "protocol", (int)r.Protocol, "direction", (int)r.Direction, "interfaces", list.ToArray());
        }
        internal static object Firewall(string iface, string backupDirectory, bool apply)
        {
            if (!Regex.IsMatch(iface, @"^ScreenSh-[a-f0-9]{16}$"))
                throw new ArgumentException("Invalid ScreenSh interface name");
            dynamic policy = Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FwPolicy2"));
            var rules = new List<Dictionary<string, object>>();
            foreach (dynamic r in policy.Rules)
                if (((string)r.Name).StartsWith("EasyTier " + iface + " - "))
                    rules.Add(Rule(r));
            var selected = SelectFirewall(rules, Interfaces(), iface, false);
            int removed = 0;
            string backup = null;
            if (apply && selected.Count > 0)
            {
                if (!Path.IsPathRooted(backupDirectory))
                    throw new IOException("Backup directory required");
                Common.NoLinks(backupDirectory);
                Directory.CreateDirectory(backupDirectory);
                string stamp = DateTime.UtcNow.ToString("yyyyMMdd-HHmmss") + "-" + Guid.NewGuid().ToString("N");
                backup = Path.Combine(backupDirectory, stamp + ".wfw");
                using (var export = Common.Start(Path.Combine(Environment.SystemDirectory, "netsh.exe"), "advfirewall export " + Common.Quote(backup), backupDirectory, true))
                {
                    if (!export.WaitForExit(20000))
                    {
                        export.Kill();
                        throw new IOException("Firewall backup timed out");
                    }
                    if (export.ExitCode != 0 || !File.Exists(backup) || new FileInfo(backup).Length == 0)
                        throw new IOException("Firewall backup failed; nothing removed");
                }
                Common.Write(Path.Combine(backupDirectory, stamp + ".json"), selected);
                var present = Interfaces();
                foreach (var entry in selected)
                {
                    if (present.Contains(Common.S(entry, "adapter")) || present.Contains(Common.S(entry, "interface")))
                        continue;
                    Dictionary<string, object> current = Rule(policy.Rules.Item(Common.S(entry, "name")));
                    if (SelectFirewall(new[] { current }, present, iface, false).Count == 1 && Convert.ToString(((object[])current["interfaces"])[0]) == Common.S(entry, "interface"))
                    {
                        policy.Rules.Remove(Common.S(entry, "name"));
                        removed++;
                    }
                }
            }
            return Common.Obj("candidates", selected.Count, "removed", removed, "backup", backup);
        }
    }
}
