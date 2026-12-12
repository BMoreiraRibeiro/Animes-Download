#!/bin/sh
# Comando forçado da chave SSH (no Proxmox): só aceita "off" ou "on".
# bl_power tem de ser tratado nos dois sentidos (4 = desligado, 0 = ligado); o lights-off.service
# desliga-o no arranque e só escrever o brilho não voltava a ligar o ecrã.
case "$SSH_ORIGINAL_COMMAND" in
  off) setterm --blank force --term linux </dev/tty1 >/dev/tty1 2>&1
       for d in /sys/class/backlight/*; do echo 0 > "$d/brightness"; echo 4 > "$d/bl_power"; done ;;
  on)  for d in /sys/class/backlight/*; do echo 0 > "$d/bl_power"; cat "$d/max_brightness" > "$d/brightness"; done
       setterm --blank poke --term linux </dev/tty1 >/dev/tty1 2>&1 ;;
  *) exit 1 ;;
esac
