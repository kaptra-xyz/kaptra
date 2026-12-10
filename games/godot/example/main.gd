extends Control
## A tiny clicker: collect coins (a reward), spend them in a shop (items).
## Rewards and prices live in kaptra-game.json on your server, not here,
## so a player cannot change them by editing the game.

var status: Label
var shop: VBoxContainer


func _ready() -> void:
	var box := VBoxContainer.new()
	box.set_anchors_and_offsets_preset(Control.PRESET_CENTER)
	box.custom_minimum_size = Vector2(320, 0)
	add_child(box)

	var coins := KaptraBalanceLabel.new()
	coins.add_theme_font_size_override("font_size", 40)
	coins.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	box.add_child(coins)

	var collect := Button.new()
	collect.text = "Finish level (+coins)"
	collect.pressed.connect(_on_collect)
	box.add_child(collect)

	shop = VBoxContainer.new()
	box.add_child(shop)

	status = Label.new()
	status.autowrap_mode = TextServer.AUTOWRAP_WORD
	box.add_child(status)

	var info := await Kaptra.load_info()
	if not info.ok:
		status.text = "Server not reachable: " + info.message
		return
	for item in info.items:
		var b := Button.new()
		b.text = "%s · %s %s" % [info.items[item].title, info.items[item].price, info.symbol]
		b.pressed.connect(_on_buy.bind(item))
		shop.add_child(b)

	var r := await Kaptra.login_guest()
	status.text = "Playing as " + Kaptra.player if r.ok else r.message

	if OS.has_environment("KAPTRA_SMOKE"):
		await _smoke()


func _on_collect() -> void:
	status.text = "…"
	var r := await Kaptra.earn("level_complete")
	status.text = "+%s coins" % r.amount if r.ok else r.message


func _on_buy(item: String) -> void:
	status.text = "…"
	var r := await Kaptra.buy(item)
	status.text = "Bought %s" % item if r.ok else r.message


## Headless check used in CI: godot --headless with KAPTRA_SMOKE=1
func _smoke() -> void:
	var e := await Kaptra.earn("level_complete")
	print("SMOKE earn ", e.ok, " ", e.get("balance", e.get("message")))
	var again := await Kaptra.earn("level_complete")
	print("SMOKE earn-again ", again.ok, " ", again.get("error", ""))
	var b := await Kaptra.buy("extra_life")
	print("SMOKE buy ", b.ok, " ", b.get("balance", b.get("error", "")))
	var bal := await Kaptra.balance()
	print("SMOKE balance ", bal.get("balance"), " label=", Kaptra.last_balance)
	get_tree().quit()
