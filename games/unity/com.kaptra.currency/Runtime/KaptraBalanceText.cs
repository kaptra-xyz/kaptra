using UnityEngine;
using UnityEngine.Events;

namespace Kaptra
{
    /// <summary>
    /// Shows the player's balance of KaptraClient.Default in any text component.
    /// In the Inspector, add your Text or TextMeshPro object to "On Balance Text" and pick its "text" property
    /// (the dynamic string one, at the top of the list).
    /// </summary>
    [AddComponentMenu("Kaptra/Kaptra Balance Text")]
    public class KaptraBalanceText : MonoBehaviour
    {
        [Tooltip("{balance} and {symbol} are replaced")]
        public string Format = "{balance} {symbol}";

        [Tooltip("Receives the formatted text, e.g. \"120 GOLD\"")]
        public UnityEvent<string> OnBalanceText = new UnityEvent<string>();

        KaptraClient client;

        void OnEnable()
        {
            client = KaptraClient.Default;
            if (client == null)
            {
                Debug.LogWarning("KaptraBalanceText: call KaptraClient.Init(url) before this object is enabled");
                return;
            }
            client.BalanceChanged += Show;
            if (!string.IsNullOrEmpty(client.LastBalance)) Show(client.LastBalance);
        }

        void OnDisable()
        {
            if (client != null) client.BalanceChanged -= Show;
        }

        void Show(string balance)
        {
            OnBalanceText.Invoke(Format.Replace("{balance}", balance).Replace("{symbol}", client.Symbol).Trim());
        }
    }
}
