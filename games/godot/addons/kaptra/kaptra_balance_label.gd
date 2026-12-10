@icon("res://addons/kaptra/icon.svg")
class_name KaptraBalanceLabel
extends Label
## A Label that always shows the player's balance, e.g. "120 GOLD".

## Text around the balance; {balance} and {symbol} are replaced.
@export var format := "{balance} {symbol}"


func _ready() -> void:
	var k := get_node_or_null("/root/Kaptra")
	if k == null:
		text = "Kaptra plugin is off"
		return
	k.balance_changed.connect(_show)
	if k.last_balance != "":
		_show(k.last_balance)


func _show(balance: String) -> void:
	var k := get_node("/root/Kaptra")
	var symbol := str(k.info.get("symbol", ""))
	text = format.replace("{balance}", balance).replace("{symbol}", symbol).strip_edges()
