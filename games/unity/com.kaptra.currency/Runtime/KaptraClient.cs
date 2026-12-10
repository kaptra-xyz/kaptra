using System;
using System.Collections.Generic;
using System.Text;
using System.Threading.Tasks;
using UnityEngine;
using UnityEngine.Networking;

namespace Kaptra
{
    /// <summary>
    /// Kaptra game currency client. Talks to your kaptra-game-server; the game never holds a key or secret,
    /// only the player's session token.
    /// <code>
    /// var kaptra = new KaptraClient("https://game.example.com");
    /// kaptra.BalanceChanged += b => coins.text = b;
    /// await kaptra.LoginGuest();
    /// var r = await kaptra.Earn("level_complete");
    /// if (!r.Ok) Debug.Log(r.Message);
    /// </code>
    /// Call it from the main thread (Start, button handlers, coroutines); it works in WebGL too.
    /// </summary>
    public class KaptraClient
    {
        const string PrefsKey = "kaptra.";

        /// <summary>Shared client for games with one server. Set it up once with KaptraClient.Init(url).</summary>
        public static KaptraClient Default { get; private set; }

        // keeps Play mode correct with Domain Reload turned off
        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.SubsystemRegistration)]
        static void ResetStatics() => Default = null;

        public static KaptraClient Init(string serverUrl)
        {
            Default = new KaptraClient(serverUrl);
            return Default;
        }

        public readonly string ServerUrl;
        public string Token { get; private set; }
        public string Player { get; private set; }
        public string LastBalance { get; private set; } = "";
        /// <summary>Currency, rewards and items from the server's kaptra-game.json, after LoadInfo().</summary>
        public KaptraResult Info { get; private set; }
        public int TimeoutSeconds = 20;

        /// <summary>Raised with the new balance (e.g. "120.5") after every successful call that changes or reads it.</summary>
        public event Action<string> BalanceChanged;
        /// <summary>Raised on every failed call with (error code, message).</summary>
        public event Action<string, string> RequestFailed;

        public KaptraClient(string serverUrl)
        {
            if (string.IsNullOrEmpty(serverUrl)) throw new ArgumentException("serverUrl is required");
            ServerUrl = serverUrl.TrimEnd('/');
            Token = PlayerPrefs.GetString(PrefsKey + "token", "");
            Player = PlayerPrefs.GetString(PrefsKey + "player", "");
        }

        public bool IsLoggedIn => !string.IsNullOrEmpty(Token);
        public string Symbol => Info != null ? Info.Get("symbol") : "";

        public async Task<KaptraResult> LoadInfo()
        {
            var r = await Send("GET", "/v1/info", null);
            if (r.Ok) Info = r;
            return r;
        }

        /// <summary>Logs in as a guest tied to this device. Safe to call on every start.</summary>
        public async Task<KaptraResult> LoginGuest()
        {
            var deviceId = PlayerPrefs.GetString(PrefsKey + "device", "");
            if (string.IsNullOrEmpty(deviceId))
            {
                deviceId = Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N").Substring(0, 16);
                PlayerPrefs.SetString(PrefsKey + "device", deviceId);
            }
            var r = await Send("POST", "/v1/session/guest", new Dictionary<string, string> { { "deviceId", deviceId } });
            if (r.Ok)
            {
                SetSession(r.Get("token"), r.Get("player"));
                await Balance();
            }
            return r;
        }

        /// <summary>For games with their own accounts: your backend gets the token from POST /v1/session with the server secret.</summary>
        public Task<KaptraResult> UseToken(string token, string playerId = "")
        {
            SetSession(token, playerId);
            return Balance();
        }

        public Task<KaptraResult> Balance() => Send("GET", "/v1/balance", null);

        /// <summary>Claims a reward from kaptra-game.json; the server enforces amount, cooldown and daily limits.</summary>
        public Task<KaptraResult> Earn(string reward) =>
            Send("POST", "/v1/earn", new Dictionary<string, string> { { "reward", reward } });

        /// <summary>Buys an item from kaptra-game.json at its price.</summary>
        public Task<KaptraResult> Buy(string item) =>
            Send("POST", "/v1/buy", new Dictionary<string, string> { { "item", item } });

        /// <summary>Pays the studio any amount, given as a string such as "12.5".</summary>
        public Task<KaptraResult> Spend(string amount, string reason = "") =>
            Send("POST", "/v1/spend", new Dictionary<string, string> { { "amount", amount }, { "reason", reason } });

        /// <summary>Sends coins to the player's own Kaptra wallet, if the game allows it.</summary>
        public Task<KaptraResult> Withdraw(string toAddress, string amount) =>
            Send("POST", "/v1/withdraw", new Dictionary<string, string> { { "to", toAddress }, { "amount", amount } });

        public void Logout()
        {
            SetSession("", "");
            LastBalance = "";
        }

        void SetSession(string token, string player)
        {
            Token = token;
            Player = player;
            PlayerPrefs.SetString(PrefsKey + "token", token);
            PlayerPrefs.SetString(PrefsKey + "player", player);
            PlayerPrefs.Save();
        }

        async Task<KaptraResult> Send(string method, string path, Dictionary<string, string> body)
        {
            var req = new UnityWebRequest(ServerUrl + path, method) { downloadHandler = new DownloadHandlerBuffer(), timeout = TimeoutSeconds };
            if (body != null)
            {
                req.uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(MiniJson.Write(body)));
                req.SetRequestHeader("Content-Type", "application/json");
            }
            if (!string.IsNullOrEmpty(Token)) req.SetRequestHeader("Authorization", "Bearer " + Token);

            var done = new TaskCompletionSource<bool>();
            req.SendWebRequest().completed += _ => done.TrySetResult(true);
            await done.Task;

            KaptraResult result;
            using (req)
            {
                var parsed = MiniJson.Parse(req.downloadHandler != null ? req.downloadHandler.text : "") as Dictionary<string, object>;
                long status = req.responseCode;
                if (req.result == UnityWebRequest.Result.ConnectionError || status == 0)
                    result = KaptraResult.Fail("network", "could not reach the game server: " + req.error);
                else if (status < 200 || status >= 300)
                {
                    if (status == 401) Token = "";
                    var code = parsed != null && parsed.TryGetValue("error", out var e) ? Convert.ToString(e) : "http_" + status;
                    var msg = parsed != null && parsed.TryGetValue("message", out var m) ? Convert.ToString(m) : "HTTP " + status;
                    result = KaptraResult.Fail(code, msg);
                }
                else result = new KaptraResult { Ok = true, Data = parsed ?? new Dictionary<string, object>() };
            }

            if (!result.Ok) RequestFailed?.Invoke(result.Error, result.Message);
            else if (result.Data.ContainsKey("balance"))
            {
                LastBalance = result.Balance;
                BalanceChanged?.Invoke(LastBalance);
            }
            return result;
        }
    }
}
