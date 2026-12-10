using System.Collections.Generic;
using Kaptra;
using UnityEngine;

namespace Kaptra.Samples
{
/// <summary>
/// Drop on any GameObject in an empty scene and press Play. Earn coins, buy items.
/// Rewards and prices live in kaptra-game.json on your server, so players cannot change them.
/// </summary>
public class KaptraClickerExample : MonoBehaviour
{
    public string ServerUrl = "http://localhost:8787";

    KaptraClient kaptra;
    string status = "Connecting…";
    readonly List<KeyValuePair<string, string>> items = new List<KeyValuePair<string, string>>();
    bool busy;

    async void Start()
    {
        kaptra = KaptraClient.Init(ServerUrl);
        var info = await kaptra.LoadInfo();
        if (!info.Ok) { status = "Server not reachable: " + info.Message; return; }
        var list = info.GetObject("items");
        if (list != null)
            foreach (var kv in list)
            {
                var it = kv.Value as Dictionary<string, object>;
                object title = kv.Key, price = "?";
                if (it != null) { it.TryGetValue("title", out title); it.TryGetValue("price", out price); }
                items.Add(new KeyValuePair<string, string>(kv.Key, title + " · " + price + " " + kaptra.Symbol));
            }
        var r = await kaptra.LoginGuest();
        status = r.Ok ? "Playing as " + kaptra.Player : r.Message;
    }

    async void Run(System.Threading.Tasks.Task<KaptraResult> call, string okText)
    {
        busy = true;
        status = "…";
        var r = await call;
        status = r.Ok ? okText : r.Message;
        busy = false;
    }

    void OnGUI()
    {
        GUI.skin.label.fontSize = GUI.skin.button.fontSize = 22;
        GUILayout.BeginArea(new Rect(Screen.width / 2 - 200, 60, 400, 600));
        string balance = kaptra == null ? "" : kaptra.LastBalance + " " + kaptra.Symbol;
        GUILayout.Label("<size=48><b>" + balance + "</b></size>");
        GUI.enabled = !busy && kaptra != null && kaptra.IsLoggedIn;
        if (GUILayout.Button("Finish level (+coins)", GUILayout.Height(48))) Run(kaptra.Earn("level_complete"), "Coins added");
        foreach (var it in items)
            if (GUILayout.Button(it.Value, GUILayout.Height(40))) Run(kaptra.Buy(it.Key), "Bought " + it.Key);
        GUI.enabled = true;
        GUILayout.Label(status);
        GUILayout.EndArea();
    }
}
}
