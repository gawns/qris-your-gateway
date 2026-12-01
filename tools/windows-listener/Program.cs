using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace AthhjQrisListener
{
    public class ListenerConfig
    {
        public string notify_url = "https://athhj.my.id/api/payment/notify";
        public string heartbeat_url = "https://athhj.my.id/api/payment/heartbeat";
        public string webhook_secret = "GANTI_DENGAN_PAYMENT_WEBHOOK_SECRET";
        public string device_id = "rdp-win-01";
        public string adb_path = "";
        public string[] adb_targets = new[] { "127.0.0.1:5555", "127.0.0.1:5557", "127.0.0.1:62001", "127.0.0.1:7555", "127.0.0.1:16384" };
        public string[] allowed_packages = new[] { "id.dana", "com.gojek.gopaymerchant", "com.gojek.gobiz" };
        public int poll_interval_ms = 2000;
        public int heartbeat_interval_sec = 300;
    }

    public class NotificationItem
    {
        public string Key;
        public string PackageName;
        public long PostTime;
        public string Title;
        public string Text;
    }

    public class QueuedPost
    {
        public string url;
        public string body;
        public long queued_at;
    }

    internal static class Program
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 };
        private static readonly string BaseDir = AppDomain.CurrentDomain.BaseDirectory;
        private static readonly string ConfigPath = Path.Combine(BaseDir, "config.json");
        private static readonly string QueuePath = Path.Combine(BaseDir, "queue.json");
        private static readonly object QueueLock = new object();

        public static int Main(string[] args)
        {
            ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072 | SecurityProtocolType.Tls12;

            if (args.Length > 0 && string.Equals(args[0], "--self-test", StringComparison.OrdinalIgnoreCase))
            {
                return RunSelfTest();
            }

            ListenerConfig cfg = LoadOrCreateConfig();
            if (cfg == null)
            {
                return 1;
            }

            if (string.IsNullOrWhiteSpace(cfg.webhook_secret) || cfg.webhook_secret.StartsWith("GANTI_"))
            {
                Console.Error.WriteLine("[ERROR] webhook_secret di config.json belum diisi.");
                return 1;
            }

            if (args.Length > 0 && string.Equals(args[0], "--test", StringComparison.OrdinalIgnoreCase))
            {
                return SendHeartbeat(cfg) ? 0 : 1;
            }

            if (args.Length > 0 && string.Equals(args[0], "--debug-adb", StringComparison.OrdinalIgnoreCase))
            {
                return RunDebugAdb(cfg);
            }

            if (args.Length > 1 && string.Equals(args[0], "--simulate", StringComparison.OrdinalIgnoreCase))
            {
                string simText = string.Join(" ", args, 1, args.Length - 1);
                var payload = new Dictionary<string, object>
                {
                    { "source", "windows-rdp" },
                    { "package_name", "id.dana" },
                    { "title", "DANA Bisnis" },
                    { "text", simText },
                    { "posted_at", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() },
                    { "notif_id", "sim-" + Guid.NewGuid().ToString("N").Substring(0, 12) }
                };
                string body = Json.Serialize(payload);
                string resp;
                bool ok = PostSigned(cfg, cfg.notify_url, body, out resp);
                Console.WriteLine(ok ? "[OK] Simulate terkirim: " + resp : "[FAIL] Simulate gagal: " + resp);
                return ok ? 0 : 1;
            }

            RunLoop(cfg);
            return 0;
        }

        private static ListenerConfig LoadOrCreateConfig()
        {
            if (!File.Exists(ConfigPath))
            {
                var sample = new ListenerConfig();
                string formatted = FormatJson(Json.Serialize(sample));
                File.WriteAllText(ConfigPath, formatted, Encoding.UTF8);
                Console.WriteLine("[INFO] config.json dibuat di: " + ConfigPath);
                Console.WriteLine("[INFO] Silakan isi webhook_secret sesuai PAYMENT_WEBHOOK_SECRET di Cloudflare, lalu jalankan lagi.");
                return null;
            }

            try
            {
                string raw = File.ReadAllText(ConfigPath, Encoding.UTF8);
                var cfg = Json.Deserialize<ListenerConfig>(raw);
                if (cfg == null) throw new Exception("config.json kosong");
                if (cfg.allowed_packages == null || cfg.allowed_packages.Length == 0)
                    cfg.allowed_packages = new[] { "id.dana", "com.gojek.gopaymerchant", "com.gojek.gobiz" };
                if (cfg.poll_interval_ms < 1000) cfg.poll_interval_ms = 1000;
                if (cfg.heartbeat_interval_sec < 30) cfg.heartbeat_interval_sec = 30;
                return cfg;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("[ERROR] Gagal membaca config.json: " + ex.Message);
                return null;
            }
        }

        private static string FormatJson(string raw)
        {
            return raw.Replace(",\"", ",\r\n  \"").Replace("{\"", "{\r\n  \"").Replace("}", "\r\n}");
        }

        public static string SignPayload(string secret, string deviceId, string timestamp, string nonce, string rawBody)
        {
            string canonical = deviceId + "\n" + timestamp + "\n" + nonce + "\n" + (rawBody ?? "");
            using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(secret)))
            {
                byte[] hash = hmac.ComputeHash(Encoding.UTF8.GetBytes(canonical));
                var sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++)
                    sb.Append(hash[i].ToString("x2"));
                return sb.ToString();
            }
        }

        private static bool PostSigned(ListenerConfig cfg, string url, string rawBody, out string responseText)
        {
            responseText = "";
            try
            {
                string ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString();
                string nonce = Guid.NewGuid().ToString("N");
                string sig = SignPayload(cfg.webhook_secret, cfg.device_id, ts, nonce, rawBody);

                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "POST";
                req.ContentType = "application/json; charset=utf-8";
                req.Timeout = 10000;
                req.ReadWriteTimeout = 10000;
                req.Headers["X-Device-Id"] = cfg.device_id;
                req.Headers["X-Timestamp"] = ts;
                req.Headers["X-Nonce"] = nonce;
                req.Headers["X-Signature"] = sig;

                byte[] data = Encoding.UTF8.GetBytes(rawBody);
                req.ContentLength = data.Length;
                using (Stream reqStream = req.GetRequestStream())
                {
                    reqStream.Write(data, 0, data.Length);
                }

                using (var res = (HttpWebResponse)req.GetResponse())
                using (var reader = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                {
                    responseText = reader.ReadToEnd();
                    return (int)res.StatusCode >= 200 && (int)res.StatusCode < 300;
                }
            }
            catch (WebException wex)
            {
                if (wex.Response != null)
                {
                    using (var errReader = new StreamReader(wex.Response.GetResponseStream(), Encoding.UTF8))
                        responseText = errReader.ReadToEnd();
                }
                else
                {
                    responseText = wex.Message;
                }
                return false;
            }
            catch (Exception ex)
            {
                responseText = ex.Message;
                return false;
            }
        }

        private static bool SendHeartbeat(ListenerConfig cfg)
        {
            var payload = new Dictionary<string, object>
            {
                { "source", "windows-rdp" },
                { "app_version", "win-exe-1.0" }
            };
            string body = Json.Serialize(payload);
            string resp;
            bool ok = PostSigned(cfg, cfg.heartbeat_url, body, out resp);
            Log(ok ? "Heartbeat OK" : "Heartbeat GAGAL: " + resp);
            return ok;
        }

        private static void Enqueue(string url, string body)
        {
            lock (QueueLock)
            {
                List<QueuedPost> list = LoadQueue();
                list.Add(new QueuedPost { url = url, body = body, queued_at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
                File.WriteAllText(QueuePath, Json.Serialize(list), Encoding.UTF8);
            }
        }

        private static List<QueuedPost> LoadQueue()
        {
            try
            {
                if (!File.Exists(QueuePath)) return new List<QueuedPost>();
                string raw = File.ReadAllText(QueuePath, Encoding.UTF8);
                return Json.Deserialize<List<QueuedPost>>(raw) ?? new List<QueuedPost>();
            }
            catch
            {
                return new List<QueuedPost>();
            }
        }

        private static void FlushQueue(ListenerConfig cfg)
        {
            List<QueuedPost> list;
            lock (QueueLock)
            {
                list = LoadQueue();
                if (list.Count == 0) return;
            }

            var remaining = new List<QueuedPost>();
            long cutoff = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 6L * 3600L * 1000L;
            foreach (QueuedPost item in list)
            {
                if (item.queued_at < cutoff) continue;
                string resp;
                if (PostSigned(cfg, item.url, item.body, out resp))
                {
                    Log("Antrean terkirim ulang: " + resp);
                }
                else
                {
                    remaining.Add(item);
                }
            }

            lock (QueueLock)
            {
                File.WriteAllText(QueuePath, Json.Serialize(remaining), Encoding.UTF8);
            }
        }

        private static string FindAdb(ListenerConfig cfg)
        {
            if (!string.IsNullOrWhiteSpace(cfg.adb_path) && File.Exists(cfg.adb_path))
                return cfg.adb_path;

            string[] candidates = new[]
            {
                Path.Combine(BaseDir, "adb.exe"),
                @"C:\LDPlayer\LDPlayer9\adb.exe",
                @"C:\LDPlayer\LDPlayer4.0\adb.exe",
                @"D:\LDPlayer\LDPlayer9\adb.exe",
                @"C:\Program Files\BlueStacks_nxt\HD-Adb.exe",
                @"C:\Program Files (x86)\Nox\bin\nox_adb.exe",
                @"C:\Program Files\Netease\MuMuPlayerGlobal-12.0\shell\adb.exe",
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Android\Sdk\platform-tools\adb.exe"),
                @"C:\platform-tools\adb.exe"
            };
            foreach (string c in candidates)
            {
                if (!string.IsNullOrWhiteSpace(c) && File.Exists(c)) return c;
            }
            return "adb.exe";
        }

        private static bool RunProcess(string file, string args, int timeoutMs, out string stdout, out string stderr)
        {
            stdout = "";
            stderr = "";
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = file,
                    Arguments = args,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true,
                    StandardOutputEncoding = Encoding.UTF8
                };
                using (var proc = Process.Start(psi))
                {
                    stdout = proc.StandardOutput.ReadToEnd() ?? "";
                    stderr = proc.StandardError.ReadToEnd() ?? "";
                    if (!proc.WaitForExit(timeoutMs))
                    {
                        try { proc.Kill(); } catch { }
                        stderr = "timeout";
                        return false;
                    }
                    return true;
                }
            }
            catch (Exception ex)
            {
                stderr = ex.Message;
                return false;
            }
        }

        private static string RunProcess(string file, string args, int timeoutMs)
        {
            string so, se;
            RunProcess(file, args, timeoutMs, out so, out se);
            return so;
        }

        private static int RunDebugAdb(ListenerConfig cfg)
        {
            string adb = FindAdb(cfg);
            Console.WriteLine("ADB path : " + adb);
            string so, se;
            if (!RunProcess(adb, "devices", 5000, out so, out se))
            {
                Console.Error.WriteLine("[ERROR] Gagal menjalankan ADB: " + se);
                Console.Error.WriteLine("Pastikan adb.exe (Android Platform-Tools) ada di folder dist\\ atau PATH.");
                return 1;
            }
            Console.WriteLine("--- adb devices ---");
            Console.WriteLine(so.Trim());
            var devices = new List<string>();
            var unauth = new List<string>();
            ParseDevices(so, devices, unauth);
            if (unauth.Count > 0) Console.WriteLine("[WARN] Device UNAUTHORIZED (tekan Allow USB Debugging di HP): " + string.Join(", ", unauth));
            if (devices.Count == 0)
            {
                Console.WriteLine("[WARN] Tidak ada device siap. Pastikan USB Debugging aktif.");
                return 1;
            }
            foreach (string dev in devices)
            {
                Console.WriteLine("--- Notifikasi GoPay/DANA di " + dev + " ---");
                string dump = RunProcess(adb, "-s \"" + dev + "\" shell dumpsys notification --noredact", 6000);
                if (string.IsNullOrWhiteSpace(dump))
                {
                    Console.WriteLine("(dumpsys notification kosong — coba tanpa --noredact atau cek izin ADB)");
                    continue;
                }
                string[] blocks = Regex.Split(dump, @"(?=\bNotificationRecord\()");
                int shown = 0;
                foreach (string b in blocks)
                {
                    if (!b.StartsWith("NotificationRecord(", StringComparison.Ordinal)) continue;
                    var pm = Regex.Match(b, @"\bpkg=([^\s\)]+)");
                    string pkg = pm.Success ? pm.Groups[1].Value.Trim() : "";
                    if (!Regex.IsMatch(pkg, "gojek|gopay|dana|qris", RegexOptions.IgnoreCase)) continue;
                    shown++;
                    Console.WriteLine("pkg=" + pkg + " | title=" + ExtractExtraField(b, "android.title") + " | text=" + ExtractExtraField(b, "android.text"));
                }
                if (shown == 0) Console.WriteLine("(Belum ada notifikasi dari GoPay Merchant/GoBiz/DANA yang aktif di bar notifikasi HP)");
            }
            return 0;
        }

        private static List<string> DiscoverDevices(string adb, ListenerConfig cfg, out bool adbOk, out List<string> unauthorized)
        {
            var devices = new List<string>();
            unauthorized = new List<string>();
            string out1, err1;
            adbOk = RunProcess(adb, "devices", 4000, out out1, out err1);
            if (!adbOk) return devices;
            ParseDevices(out1, devices, unauthorized);
            if (devices.Count == 0 && unauthorized.Count == 0 && cfg.adb_targets != null)
            {
                foreach (string target in cfg.adb_targets)
                {
                    if (string.IsNullOrWhiteSpace(target)) continue;
                    RunProcess(adb, "connect " + target.Trim(), 2500);
                }
                string out2, err2;
                if (RunProcess(adb, "devices", 4000, out out2, out err2))
                    ParseDevices(out2, devices, unauthorized);
            }
            return devices;
        }

        private static void ParseDevices(string adbOutput, List<string> devices, List<string> unauthorized)
        {
            if (string.IsNullOrWhiteSpace(adbOutput)) return;
            foreach (string rawLine in adbOutput.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string line = rawLine.Trim();
                if (line.StartsWith("List of devices", StringComparison.OrdinalIgnoreCase)) continue;
                var m = Regex.Match(line, @"^(\S+)\s+device\b");
                if (m.Success && !devices.Contains(m.Groups[1].Value))
                    devices.Add(m.Groups[1].Value);
                var mu = Regex.Match(line, @"^(\S+)\s+unauthorized\b");
                if (mu.Success && unauthorized != null && !unauthorized.Contains(mu.Groups[1].Value))
                    unauthorized.Add(mu.Groups[1].Value);
            }
        }

        public static List<NotificationItem> ParseDumpsysNotifications(string dump, HashSet<string> allowedPackages)
        {
            var items = new List<NotificationItem>();
            if (string.IsNullOrWhiteSpace(dump)) return items;

            string[] blocks = Regex.Split(dump, @"(?=\bNotificationRecord\()");
            foreach (string block in blocks)
            {
                if (!block.StartsWith("NotificationRecord(", StringComparison.Ordinal)) continue;

                var pkgMatch = Regex.Match(block, @"\bpkg=([^\s\)]+)");
                if (!pkgMatch.Success) continue;
                string pkg = pkgMatch.Groups[1].Value.Trim();
                if (allowedPackages != null && !allowedPackages.Contains(pkg)) continue;

                var keyMatch = Regex.Match(block, @"\bkey=([^\s\)]+)");
                string key = keyMatch.Success ? keyMatch.Groups[1].Value.Trim() : "";

                long postTime = 0;
                var ptMatch = Regex.Match(block, @"\b(?:postTime|when)=(\d{10,16})");
                if (ptMatch.Success) long.TryParse(ptMatch.Groups[1].Value, out postTime);

                string title = ExtractExtraField(block, "android.title");
                string text = ExtractExtraField(block, "android.text");
                if (string.IsNullOrWhiteSpace(text))
                    text = ExtractExtraField(block, "android.bigText");

                if (string.IsNullOrWhiteSpace(title) && string.IsNullOrWhiteSpace(text)) continue;

                items.Add(new NotificationItem
                {
                    Key = key,
                    PackageName = pkg,
                    PostTime = postTime,
                    Title = title.Trim(),
                    Text = text.Trim()
                });
            }
            return items;
        }

        private static string ExtractExtraField(string block, string fieldName)
        {
            string escaped = Regex.Escape(fieldName);
            var m = Regex.Match(block, escaped + @"\s*=\s*(?:String|SpannableString)\s*\(([^\r\n]+)\)");
            if (m.Success) return CleanValue(m.Groups[1].Value);

            var m2 = Regex.Match(block, escaped + @"\s*=\s*([^\r\n]+)");
            if (m2.Success) return CleanValue(m2.Groups[1].Value);

            return "";
        }

        private static string CleanValue(string raw)
        {
            string v = (raw ?? "").Trim();
            if (v.Equals("null", StringComparison.OrdinalIgnoreCase)) return "";
            if (v.EndsWith(")") && v.IndexOf('(') < 0) v = v.Substring(0, v.Length - 1).Trim();
            return v;
        }

        private static void RunLoop(ListenerConfig cfg)
        {
            string adb = FindAdb(cfg);
            var allowed = new HashSet<string>(cfg.allowed_packages, StringComparer.OrdinalIgnoreCase);
            var seen = new HashSet<string>();
            long startupMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            long lastHeartbeat = 0;
            long lastFlush = 0;

            Log("Athhj QRIS Windows Listener berjalan...");
            Log("Device ID : " + cfg.device_id);
            Log("ADB       : " + adb);
            Log("Whitelist : " + string.Join(", ", allowed));

            string lastAdbState = "";
            while (true)
            {
                long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                if (now - lastHeartbeat >= cfg.heartbeat_interval_sec * 1000L)
                {
                    SendHeartbeat(cfg);
                    lastHeartbeat = now;
                }
                if (now - lastFlush >= 15000L)
                {
                    FlushQueue(cfg);
                    lastFlush = now;
                }

                bool adbOk;
                List<string> unauth;
                List<string> devices = DiscoverDevices(adb, cfg, out adbOk, out unauth);
                string curState = !adbOk ? "NO_ADB" : (devices.Count > 0 ? "DEV:" + string.Join(",", devices) : (unauth.Count > 0 ? "UNAUTH:" + string.Join(",", unauth) : "NO_DEV"));
                if (curState != lastAdbState)
                {
                    lastAdbState = curState;
                    if (!adbOk) Log("[ERROR] adb.exe tidak ditemukan! Taruh adb.exe + AdbWinApi.dll + AdbWinUsbApi.dll (Platform-Tools) di folder yang sama dengan exe ini.");
                    else if (devices.Count > 0) Log("[OK] ADB terhubung ke device: " + string.Join(", ", devices));
                    else if (unauth.Count > 0) Log("[WARN] HP terdeteksi tapi UNAUTHORIZED (" + string.Join(", ", unauth) + ") — tekan 'Allow USB Debugging' di layar HP!");
                    else Log("[WARN] Belum ada HP/emulator terdeteksi via ADB. Pastikan USB Debugging di HP sudah ON.");
                }

                foreach (string dev in devices)
                {
                    string dump = RunProcess(adb, "-s \"" + dev + "\" shell dumpsys notification --noredact", 5000);
                    List<NotificationItem> list = ParseDumpsysNotifications(dump, allowed);
                    foreach (NotificationItem it in list)
                    {
                        if (it.PostTime > 0 && it.PostTime < startupMs - 5000L) continue;
                        string dedupKey = (it.Key ?? "") + "|" + it.PostTime + "|" + it.Title + "|" + it.Text;
                        if (seen.Contains(dedupKey)) continue;
                        seen.Add(dedupKey);
                        if (seen.Count > 1000) seen.Clear();

                        var payload = new Dictionary<string, object>
                        {
                            { "source", "windows-rdp" },
                            { "package_name", it.PackageName },
                            { "title", it.Title },
                            { "text", it.Text },
                            { "posted_at", it.PostTime > 0 ? it.PostTime : now },
                            { "notif_id", it.Key + ":" + it.PostTime }
                        };
                        string body = Json.Serialize(payload);
                        string resp;
                        if (PostSigned(cfg, cfg.notify_url, body, out resp))
                        {
                            Log("Notif terkirim (" + it.PackageName + "): " + it.Text + " -> " + resp);
                        }
                        else
                        {
                            Log("Gagal kirim notif, masuk antrean retry: " + resp);
                            Enqueue(cfg.notify_url, body);
                        }
                    }
                }

                Thread.Sleep(cfg.poll_interval_ms);
            }
        }

        private static void Log(string msg)
        {
            Console.WriteLine("[" + DateTime.Now.ToString("HH:mm:ss") + "] " + msg);
        }

        private static int RunSelfTest()
        {
            string sig = SignPayload("secret-123", "dev-1", "1700000000000", "nonce1234", "{\"a\":1}");
            if (sig.Length != 64 || !Regex.IsMatch(sig, "^[0-9a-f]{64}$"))
            {
                Console.Error.WriteLine("SELF-TEST FAIL: invalid HMAC format");
                return 1;
            }
            string sig2 = SignPayload("secret-123", "dev-1", "1700000000000", "nonce1234", "{\"a\":1}");
            if (sig != sig2)
            {
                Console.Error.WriteLine("SELF-TEST FAIL: non-deterministic HMAC");
                return 1;
            }

            string sampleDump =
                "NotificationRecord(0x1234 pkg=com.whatsapp user=UserHandle{0} id=1 tag=null key=0|com.whatsapp|1|null|101)\n" +
                "  extras={\n" +
                "    android.title=String (OTP Rahasia)\n" +
                "    android.text=String (Jangan bagikan kode 999999)\n" +
                "  }\n" +
                "  postTime=1795801192435\n" +
                "NotificationRecord(0x5678 pkg=com.gojek.gopaymerchant user=UserHandle{0} id=99 tag=qris key=0|com.gojek.gopaymerchant|99|qris|102)\n" +
                "  extras={\n" +
                "    android.title=String (Pembayaran QRIS statis diterima)\n" +
                "    android.text=String (Rp 15.001 di GHKEYAS STORE, Gaming.)\n" +
                "  }\n" +
                "  postTime=1795801192500\n";

            var allowed = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "com.gojek.gopaymerchant" };
            List<NotificationItem> parsed = ParseDumpsysNotifications(sampleDump, allowed);
            if (parsed.Count != 1)
            {
                Console.Error.WriteLine("SELF-TEST FAIL: expected 1 notification, got " + parsed.Count);
                return 1;
            }
            if (parsed[0].PackageName != "com.gojek.gopaymerchant" ||
                parsed[0].Title != "Pembayaran QRIS statis diterima" ||
                parsed[0].Text != "Rp 15.001 di GHKEYAS STORE, Gaming." ||
                parsed[0].PostTime != 1795801192500L)
            {
                Console.Error.WriteLine("SELF-TEST FAIL: unexpected parsed fields");
                return 1;
            }

            Console.WriteLine("SELF-TEST PASS: HMAC=" + sig.Substring(0, 16) + "... parsed=" + parsed[0].Text);
            return 0;
        }
    }
}
