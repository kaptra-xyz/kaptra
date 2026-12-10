@tool
extends EditorPlugin

const AUTOLOAD := "Kaptra"
const SETTING := "kaptra/server_url"


func _enter_tree() -> void:
	if not ProjectSettings.has_setting(SETTING):
		ProjectSettings.set_setting(SETTING, "http://localhost:8787")
	ProjectSettings.set_initial_value(SETTING, "http://localhost:8787")
	ProjectSettings.add_property_info({"name": SETTING, "type": TYPE_STRING, "hint": PROPERTY_HINT_NONE, "hint_string": "URL of your kaptra-game-server"})
	add_autoload_singleton(AUTOLOAD, "res://addons/kaptra/kaptra.gd")


func _exit_tree() -> void:
	remove_autoload_singleton(AUTOLOAD)
