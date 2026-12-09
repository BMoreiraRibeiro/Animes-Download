#!/bin/sh
# Comando forçado da chave SSH (no Proxmox): só aceita "off" ou "on".
case "$SSH_ORIGINAL_COMMAND" in
  off) setterm --blank force --term linux </dev/tty1 >/dev/tty1 2>&1
       for b in /sys/class/backlight/*/brightness; do [ -w "$b" ] && echo 0 > "$b"; done ;;
  on)  setterm --blank poke --term linux </dev/tty1 >/dev/tty1 2>&1
       for d in /sys/class/backlight/*; do [ -r "$d/max_brightness" ] && cat "$d/max_brightness" > "$d/brightness"; done ;;
  *) exit 1 ;;
esac
