using System.Collections.Generic;
using System.Globalization;

namespace Kaptra
{
    /// <summary>Answer of a Kaptra call. Ok is false on any failure; Error is a short code, Message says why.</summary>
    public sealed class KaptraResult
    {
        public bool Ok;
        public string Error = "";
        public string Message = "";
        /// <summary>All fields the server returned (strings, numbers, bools, nested dictionaries).</summary>
        public Dictionary<string, object> Data = new Dictionary<string, object>();

        public string Get(string key, string fallback = "")
        {
            if (Data == null || !Data.TryGetValue(key, out var v) || v == null) return fallback;
            if (v is double d) return d.ToString(CultureInfo.InvariantCulture);
            if (v is bool b) return b ? "true" : "false";
            return v.ToString();
        }

        public Dictionary<string, object> GetObject(string key)
        {
            return Data != null && Data.TryGetValue(key, out var v) ? v as Dictionary<string, object> : null;
        }

        /// <summary>Player's balance after the call, e.g. "120.5".</summary>
        public string Balance => Get("balance");
        /// <summary>Transaction hash on the Kaptra network.</summary>
        public string Tx => Get("tx");
        public string Amount => Get("amount");

        internal static KaptraResult Fail(string code, string message)
        {
            return new KaptraResult { Ok = false, Error = code, Message = message };
        }
    }
}
