extends Node
## Kaptra game currency client. Added as the autoload "Kaptra" by the plugin.
##
## [codeblock]
## await Kaptra.login_guest()
## Kaptra.balance_changed.connect(func(b): $Coins.text = b)
## var r = await Kaptra.earn("level_complete")
## if r.ok: print("tx ", r.tx) else: print(r.message)
## [/codeblock]
##
## The game never holds a key or a secret, only the player's session token.
## Every call returns a Dictionary: on success it has ok = true and the server's
## fields; on failure ok = false, error (a code) and message.

signal balance_changed(balance: String)
signal logged_in(player: String)
signal request_failed(code: String, message: String)

const SAVE_PATH := "user://kaptra.cfg"

## URL of your kaptra-game-server. Defaults to Project Settings > kaptra/server_url.
var server_url: String = ""
var token: String = ""
var player: String = ""
var info: Dictionary = {}
var last_balance: String = ""
## Seconds before a request gives up.
var timeout := 20.0

var _cfg := ConfigFile.new()


func _ready() -> void:
	if server_url == "":
		server_url = str(ProjectSettings.get_setting("kaptra/server_url", "http://localhost:8787"))
	_cfg.load(SAVE_PATH)
	token = str(_cfg.get_value("session", "token", ""))
	player = str(_cfg.get_value("session", "player", ""))


func is_logged_in() -> bool:
	return token != ""


## Currency name, symbol, decimals, rewards and items from the server's kaptra-game.json.
func load_info() -> Dictionary:
	var r := await _call(HTTPClient.METHOD_GET, "/v1/info")
	if r.ok:
		info = r
	return r


## Logs in as a guest tied to this device. Safe to call on every start.
func login_guest() -> Dictionary:
	var device_id := str(_cfg.get_value("session", "device_id", ""))
	if device_id == "":
		device_id = Crypto.new().generate_random_bytes(24).hex_encode()
		_cfg.set_value("session", "device_id", device_id)
	var r := await _call(HTTPClient.METHOD_POST, "/v1/session/guest", {"deviceId": device_id})
	if r.ok:
		_set_session(str(r.token), str(r.player))
		await balance()
	return r


## For games with their own accounts: your backend gets a token from
## POST /v1/session (with the server secret) and hands it to the game.
func use_token(session_token: String, player_id: String = "") -> Dictionary:
	_set_session(session_token, player_id)
	return await balance()


func balance() -> Dictionary:
	var r := await _call(HTTPClient.METHOD_GET, "/v1/balance")
	if r.ok:
		_emit_balance(r)
	return r


## Claims a reward defined in kaptra-game.json (amount, cooldown and daily limit are enforced by the server).
func earn(reward: String) -> Dictionary:
	var r := await _call(HTTPClient.METHOD_POST, "/v1/earn", {"reward": reward})
	if r.ok:
		_emit_balance(r)
	return r


## Buys an item defined in kaptra-game.json at its price.
func buy(item: String) -> Dictionary:
	var r := await _call(HTTPClient.METHOD_POST, "/v1/buy", {"item": item})
	if r.ok:
		_emit_balance(r)
	return r


## Pays the studio any amount (amount as a string, e.g. "12.5").
func spend(amount: String, reason: String = "") -> Dictionary:
	var r := await _call(HTTPClient.METHOD_POST, "/v1/spend", {"amount": amount, "reason": reason})
	if r.ok:
		_emit_balance(r)
	return r


## Sends coins to the player's own Kaptra wallet, if the game allows it.
func withdraw(to_address: String, amount: String) -> Dictionary:
	var r := await _call(HTTPClient.METHOD_POST, "/v1/withdraw", {"to": to_address, "amount": amount})
	if r.ok:
		_emit_balance(r)
	return r


func logout() -> void:
	_set_session("", "")
	last_balance = ""


func _set_session(t: String, p: String) -> void:
	token = t
	player = p
	_cfg.set_value("session", "token", t)
	_cfg.set_value("session", "player", p)
	_cfg.save(SAVE_PATH)
	if p != "":
		logged_in.emit(p)


func _emit_balance(r: Dictionary) -> void:
	if r.has("balance"):
		last_balance = str(r.balance)
		balance_changed.emit(last_balance)


func _call(method: int, path: String, body: Variant = null) -> Dictionary:
	var http := HTTPRequest.new()
	http.timeout = timeout
	add_child(http)
	var headers := PackedStringArray(["Content-Type: application/json", "Accept: application/json"])
	if token != "":
		headers.append("Authorization: Bearer " + token)
	var data := "" if body == null else JSON.stringify(body)
	var err := http.request(server_url.trim_suffix("/") + path, headers, method, data)
	if err != OK:
		http.queue_free()
		return _fail("network", "could not start the request (error %d)" % err)
	var res: Array = await http.request_completed
	http.queue_free()
	var result: int = res[0]
	var status: int = res[1]
	var text: String = (res[3] as PackedByteArray).get_string_from_utf8()
	if result != HTTPRequest.RESULT_SUCCESS:
		return _fail("network", "could not reach the game server (result %d)" % result)
	var parsed: Variant = JSON.parse_string(text)
	var dict: Dictionary = parsed if parsed is Dictionary else {}
	if status < 200 or status >= 300:
		if status == 401:
			token = ""
		return _fail(str(dict.get("error", "http_%d" % status)), str(dict.get("message", "HTTP %d" % status)))
	dict["ok"] = true
	return dict


func _fail(code: String, message: String) -> Dictionary:
	request_failed.emit(code, message)
	return {"ok": false, "error": code, "message": message}
