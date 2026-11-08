#!/usr/bin/env bash
# Обновление VeltriX до этапа 7: графики цен (90 дней, касание графика, показатели периода, «Нет данных»).
# Новых библиотек не нужно.
# Запуск из папки, где лежит папка mobile:
#   bash etap7/apply.sh                 (проект в ./mobile)
#   bash etap7/apply.sh путь/к/проекту  (если проект лежит в другом месте)
set -euo pipefail

KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="${1:-mobile}"

if [ ! -d "$PROJECT/src" ] || [ ! -d "$PROJECT/app" ]; then
  echo "Не нахожу папки $PROJECT/src и $PROJECT/app."
  echo "Если проект лежит в другом месте, укажите путь: bash etap7/apply.sh путь/к/проекту"
  exit 1
fi
if [ ! -f "$PROJECT/src/hooks/useFavoriteCoins.ts" ]; then
  echo "Похоже, этап 6 не применён (нет src/hooks/useFavoriteCoins.ts). Сначала примените etap6."
  exit 1
fi

BACKUP="$(dirname "$PROJECT")/veltrix-backup-etap7"
if [ -e "$BACKUP" ]; then
  echo "Папка $BACKUP уже есть: похоже, обновление уже применялось. Ничего не меняю."
  exit 1
fi
mkdir -p "$BACKUP"

echo "[1/3] Сохраняю копии заменяемых файлов в $BACKUP"
(cd "$KIT_DIR/files" && find . -type f) | while read -r f; do
  if [ -e "$PROJECT/$f" ]; then
    mkdir -p "$BACKUP/$(dirname "$f")"
    cp "$PROJECT/$f" "$BACKUP/$f"
  fi
done

echo "[2/3] Копирую обновлённые файлы"
cp -r "$KIT_DIR/files/." "$PROJECT/"

echo "[3/3] Проверка типов TypeScript:"
if (cd "$PROJECT" && npx tsc --noEmit); then
  echo "  Ошибок типов нет."
else
  echo "  ВНИМАНИЕ: есть ошибки типов (список выше). Скопируйте его и пришлите мне."
fi

echo
echo "Готово. Старые версии файлов лежат в $BACKUP"
echo "Запуск (с очисткой кэша):"
echo "  cd $PROJECT"
echo "  npx expo start --tunnel --clear"
