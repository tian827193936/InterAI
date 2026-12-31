using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace InterAI.Desktop
{
    internal sealed class EnvironmentCheck
    {
        public string NodePath = "";
        public string CodexPath = "";
        public string SearchPath = "";
        public bool NodeOk, CodexOk, TailOk, PortFree, InterAIOnline;
        public string NodeDetail = "未找到 node.exe";
        public string CodexDetail = "未找到 Codex CLI";
        public string TailDetail = "未安装 · 可选";
        public string PortDetail = "端口不可用";

        public static EnvironmentCheck Run(int port)
        {
            var result = new EnvironmentCheck();
            var folders = SearchFolders();
            result.SearchPath = string.Join(";", folders);
            result.CheckNode(folders);
            // Probe the CLI in the original PATH order. npm shims also need the selected Node.
            if (result.NodeOk) result.SearchPath = Path.GetDirectoryName(result.NodePath) + ";" + result.SearchPath;
            result.CheckCodex(folders);
            if (result.CodexOk) Prefer(folders, Path.GetDirectoryName(result.CodexPath));
            if (result.NodePath.Length != 0) Prefer(folders, Path.GetDirectoryName(result.NodePath));
            result.SearchPath = string.Join(";", folders);
            result.CheckTail(Find(folders, "tailscale.exe"));
            result.CheckPort(port);
            return result;
        }

        private static void Prefer(List<string> folders, string folder)
        {
            folders.Remove(folder);
            folders.Insert(0, folder);
        }

        private static List<string> SearchFolders()
        {
            var result = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            // An installer can update the registry after this process inherited its PATH.
            foreach (EnvironmentVariableTarget scope in new[] { EnvironmentVariableTarget.Process,
                EnvironmentVariableTarget.Machine, EnvironmentVariableTarget.User })
            {
                try
                {
                    string path = Environment.GetEnvironmentVariable("PATH", scope) ?? "";
                    foreach (string value in path.Split(';'))
                    {
                        string folder = Environment.ExpandEnvironmentVariables(value.Trim().Trim('"'));
                        if (folder.Length != 0 && seen.Add(folder)) result.Add(folder);
                    }
                }
                catch (System.Security.SecurityException) { }
            }
            var programFiles = new[] { Environment.GetEnvironmentVariable("ProgramW6432"),
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86) };
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (local.Length != 0)
            {
                string native = Path.Combine(local, @"Programs\OpenAI\Codex\bin");
                if (seen.Add(native)) result.Add(native);
            }
            foreach (string root in programFiles)
            {
                if (string.IsNullOrEmpty(root)) continue;
                string native = Path.Combine(root, @"OpenAI\Codex\bin");
                if (seen.Add(native)) result.Add(native);
            }
            string npm = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "npm");
            if (seen.Add(npm)) result.Add(npm);
            foreach (string root in programFiles)
            {
                if (string.IsNullOrEmpty(root)) continue;
                foreach (string package in new[] { "nodejs", "Tailscale" })
                {
                    string folder = Path.Combine(root, package);
                    if (seen.Add(folder)) result.Add(folder);
                }
            }
            return result;
        }

        private static string Find(List<string> folders, string name)
        {
            foreach (string folder in folders)
            {
                string path = LocalFile(folder, name);
                if (path.Length != 0) return path;
            }
            return "";
        }

        private static string LocalFile(string folder, string name)
        {
            // Avoid probing remote shares and relative working-directory entries.
            if (folder.Length < 3 || folder[1] != ':' || (folder[2] != '\\' && folder[2] != '/')) return "";
            try
            {
                string path = Path.GetFullPath(Path.Combine(folder, name));
                if (File.Exists(path)) return path;
            }
            catch (Exception) { }
            return "";
        }

        private string ReadCommand(string file, string args, int timeout, string cwd = null)
        {
            var info = new ProcessStartInfo(file, args) {
                CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden, UseShellExecute = false,
                WorkingDirectory = cwd ?? Path.GetDirectoryName(file),
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8
            };
            info.EnvironmentVariables["PATH"] = SearchPath;
            try
            {
                using (var process = Process.Start(info))
                {
                    process.StandardInput.Close();
                    var output = process.StandardOutput.ReadToEndAsync();
                    var drain = process.StandardError.BaseStream.CopyToAsync(Stream.Null);
                    if (!process.WaitForExit(timeout))
                    {
                        process.Kill();
                        return "";
                    }
                    if (!Task.WaitAll(new Task[] { output, drain }, 500) || process.ExitCode != 0) return "";
                    return output.Result.Trim();
                }
            }
            catch (Exception) { return ""; } // Never expose command errors, paths or account details.
        }

        private static Dictionary<string, object> Json(string raw)
        {
            try { return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(raw); }
            catch (Exception) { return null; }
        }

        private void CheckNode(List<string> folders)
        {
            var elapsed = Stopwatch.StartNew();
            foreach (string folder in folders)
            {
                string file = LocalFile(folder, "node.exe");
                if (file.Length == 0) continue;
                if (NodePath.Length == 0) { NodePath = file; NodeDetail = "无法获取版本"; }
                string version = ReadCommand(file, "--version", 2000);
                var match = Regex.Match(version, @"^v([0-9]{1,4})\.[0-9]{1,4}\.[0-9]{1,4}$");
                if (match.Success)
                {
                    NodePath = file;
                    NodeOk = int.Parse(match.Groups[1].Value) >= 24;
                    NodeDetail = version + (NodeOk ? "" : " · 需 24+");
                    if (NodeOk) return;
                }
                if (elapsed.ElapsedMilliseconds >= 3000) return;
            }
        }

        private string ReadCodex(string file, string args, int timeout)
        {
            if (file.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return ReadCommand(file, args, timeout);
            // Keep installation paths out of cmd.exe command text, including paths with spaces.
            return ReadCommand(Path.Combine(Environment.SystemDirectory, "cmd.exe"),
                @"/d /c .\codex.cmd " + args, timeout, Path.GetDirectoryName(file));
        }

        private void CheckCodex(List<string> folders)
        {
            var tried = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            string fallback = "";
            foreach (string folder in folders)
            {
                foreach (string name in new[] { "codex.exe", "codex.cmd" })
                {
                    string file = LocalFile(folder, name);
                    if (file.Length == 0 || !tried.Add(file)) continue;
                    var data = Json(ReadCodex(file, "app-server daemon version", 5000));
                    object status;
                    if (data != null && data.TryGetValue("status", out status) && !string.IsNullOrWhiteSpace(status as string))
                    {
                        CodexPath = file;
                        CodexOk = true;
                        CodexDetail = (name == "codex.exe" ? "EXE" : "CMD") +
                            ((string)status == "running" ? " · 服务运行中" : " · 服务未启动");
                        return;
                    }
                    // Prefer a working daemon command, but retain a version-only CLI for first launch.
                    if (fallback.Length == 0 && Regex.IsMatch(ReadCodex(file, "--version", 2500),
                        @"^codex(?:-cli)?\s+[0-9]+\.[0-9]+\.[0-9]+(?:[-+\s]|$)")) fallback = file;
                }
            }
            CodexPath = fallback;
            CodexOk = fallback.Length != 0;
            if (CodexOk) CodexDetail = (fallback.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ?
                "EXE" : "CMD") + " · 状态未知";
            else if (tried.Count > 0) CodexDetail = "Codex CLI 不可用";
        }

        private void CheckTail(string file)
        {
            if (file.Length == 0) return;
            TailDetail = "已安装 · 状态未知";
            var data = Json(ReadCommand(file, "status --json --peers=false", 2500));
            object value;
            if (data == null || !data.TryGetValue("BackendState", out value)) return;
            string state = value as string;
            if (state == "NeedsLogin") { TailDetail = "已安装 · 待登录"; return; }
            if (state == "NeedsMachineAuth") { TailDetail = "已安装 · 待授权"; return; }
            TailDetail = "已安装 · 未连接";
            if (state != "Running") return;
            var self = data.TryGetValue("Self", out value) ? value as Dictionary<string, object> : null;
            if (self != null && self.TryGetValue("Online", out value) && object.Equals(value, false)) return;
            var ips = new HashSet<string>();
            foreach (var source in new[] { data, self })
            {
                if (source == null || !source.TryGetValue("TailscaleIPs", out value)) continue;
                var list = value as System.Collections.IEnumerable;
                if (list != null) foreach (object ip in list) if (ip is string) ips.Add((string)ip);
            }
            TailDetail = "已安装 · 网卡未就绪";
            try
            {
                foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (!Regex.IsMatch(nic.Name, @"^Tailscale(?:\d+| #?\d+)?$", RegexOptions.IgnoreCase)) continue;
                    foreach (var unicast in nic.GetIPProperties().UnicastAddresses)
                    {
                        var ip = unicast.Address;
                        var bytes = ip.GetAddressBytes();
                        if (bytes.Length != 4 || bytes[0] != 100 || bytes[1] < 64 || bytes[1] >= 128 ||
                            !ips.Contains(ip.ToString())) continue;
                        TailOk = true;
                        TailDetail = "已安装 · 已连接";
                        return;
                    }
                }
            }
            catch (NetworkInformationException) { }
        }

        public static EnvironmentCheck ProbePort(int port)
        {
            var result = new EnvironmentCheck();
            result.CheckPort(port);
            return result;
        }

        private void CheckPort(int port)
        {
            if (port < 1 || port > 65535) return;
            try
            {
                using (var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp))
                {
                    socket.ExclusiveAddressUse = true;
                    socket.Bind(new IPEndPoint(IPAddress.Loopback, port));
                    PortFree = true;
                    PortDetail = "端口可用";
                    return;
                }
            }
            catch (SocketException) { }
            PortDetail = "端口已被占用";
            try
            {
                var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/info");
                request.Proxy = null;
                request.KeepAlive = false;
                request.AllowAutoRedirect = false;
                request.Timeout = request.ReadWriteTimeout = 1500;
                using (var response = (HttpWebResponse)request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream()))
                {
                    if (response.StatusCode != HttpStatusCode.OK || response.ContentLength > 4096 ||
                        !response.ContentType.StartsWith("application/json", StringComparison.OrdinalIgnoreCase)) return;
                    var buffer = new char[4097];
                    var read = reader.ReadBlockAsync(buffer, 0, buffer.Length);
                    if (!read.Wait(1500) || read.Result >= buffer.Length) return;
                    var data = Json(new string(buffer, 0, read.Result));
                    object local, paired;
                    InterAIOnline = data != null && data.TryGetValue("local", out local) && object.Equals(local, true) &&
                        data.TryGetValue("paired", out paired) && object.Equals(paired, true);
                    if (InterAIOnline) PortDetail = "已有 InterAI 运行";
                }
            }
            catch (Exception) { }
        }
    }
}
