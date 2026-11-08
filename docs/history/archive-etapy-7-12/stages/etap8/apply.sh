#!/usr/bin/env bash
# VeltriX, этап 8: категории, расширенная сортировка и фильтры на экране рынка.
# Новых библиотек не нужно. Запуск из папки, где лежит папка mobile:
#   bash etap8/apply.sh                       (проект в ./mobile)
#   bash etap8/apply.sh путь/к/проекту        (проект в другом месте)
#   bash etap8/apply.sh --force [путь]        (заменить файлы, даже если они отличаются от этапа 7; копии сохраняются)
#   bash etap8/apply.sh --rollback [путь]     (вернуть всё, как было до этапа 8)
set -uo pipefail

KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FORCE=0
ROLLBACK=0
PROJECT=""
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --rollback) ROLLBACK=1 ;;
    *) PROJECT="$arg" ;;
  esac
done
PROJECT="${PROJECT:-mobile}"

# Эти два файла этап 8 заменяет целиком. Контрольные суммы версий этапа 7: по ним видно, что файл не менялся.
EXPECTED_HASH_types="ce49d3b51f645a640c31ebe0a477401a861315b6c78c808e46b9cbe738e6915f"
EXPECTED_HASH_marketApi="939e16483c26d6fa8e1256aaa62d9e1eb0137dc8a8e824e10b106fd14c48ed80"

REPLACED=(src/types/market.ts src/services/marketApi.ts)
NEW_FILES=(
  src/utils/numberInput.ts src/utils/categories.ts src/utils/explorer.ts
  src/hooks/useCategories.ts src/hooks/useCategoryMarkets.ts
  src/components/CategoryChips.tsx src/components/ExplorerSortBar.tsx
  src/components/FilterNumberInput.tsx src/components/FilterPanel.tsx
  src/screens/MarketsExplorerScreen.tsx
)
ROUTE="app/(tabs)/markets.tsx"
OLD_IMPORT="'../../src/screens/MarketsScreen'"
NEW_IMPORT="'../../src/screens/MarketsExplorerScreen'"

BACKUP="$(dirname "$PROJECT")/veltrix-backup-etap8"

fail() { echo; echo "ОШИБКА: $1"; shift; for line in "$@"; do echo "  $line"; done; echo; echo "Ничего не изменено."; exit 1; }
sha() { node -e "console.log(require('crypto').createHash('sha256').update(require('fs').readFileSync(process.argv[1])).digest('hex'))" "$1"; }

if ! command -v node >/dev/null 2>&1; then fail "Не найден node. Запускайте скрипт там же, где запускается проект (например, в терминале Codespaces)."; fi

# ---------------- откат ----------------
if [ "$ROLLBACK" = 1 ]; then
  [ -d "$BACKUP" ] || fail "Нет папки с копиями ($BACKUP). Откатывать нечего."
  echo "Возвращаю файлы из $BACKUP"
  for f in "${REPLACED[@]}" "$ROUTE"; do
    [ -e "$BACKUP/$f" ] && cp "$BACKUP/$f" "$PROJECT/$f" && echo "  вернул: $f"
  done
  mkdir -p "$BACKUP/moved-new-files"
  for f in "${NEW_FILES[@]}"; do
    if [ -e "$PROJECT/$f" ]; then mkdir -p "$BACKUP/moved-new-files/$(dirname "$f")"; mv "$PROJECT/$f" "$BACKUP/moved-new-files/$f"; echo "  убрал новый файл (он лежит в копиях): $f"; fi
  done
  # Папку копий переименовываем, чтобы обновление можно было применить снова.
  mv "$BACKUP" "$BACKUP-rolled-back-$(date +%Y%m%d-%H%M%S)"
  echo "Готово. Запуск: cd $PROJECT && npx expo start --tunnel --clear"
  exit 0
fi

# ---------------- проверки (до любых изменений) ----------------
[ -d "$PROJECT/src" ] && [ -d "$PROJECT/app" ] || fail "Не нахожу папки $PROJECT/src и $PROJECT/app."   "Запустите скрипт из папки, где лежит папка mobile, или укажите путь: bash etap8/apply.sh путь/к/проекту"
[ -f "$PROJECT/package.json" ] || fail "Нет файла $PROJECT/package.json: это не корень проекта Expo."

MISSING=()
REQUIRED=(
  src/services/marketApi.ts src/types/market.ts src/providers/MarketsProvider.tsx src/hooks/useMarkets.ts
  src/screens/MarketsScreen.tsx src/components/index.ts src/components/CoinCard.tsx src/components/SearchInput.tsx
  src/components/Button.tsx src/components/EmptyState.tsx src/components/ErrorState.tsx src/components/LoadingState.tsx
  src/components/Screen.tsx src/components/ScreenHeader.tsx src/utils/format.ts src/theme/index.ts
  src/hooks/useFavoriteCoins.ts src/utils/chart.ts src/hooks/usePriceHistory.ts "$ROUTE"
)
for f in "${REQUIRED[@]}"; do [ -e "$PROJECT/$f" ] || MISSING+=("$f"); done
if [ "${#MISSING[@]}" -gt 0 ]; then
  fail "Структура проекта не совпадает с ожидаемой (этапы 1–7). Не хватает файлов:" "${MISSING[@]}"     "" "Пришлите мне это сообщение целиком, и я подберу обновление под ваш проект."
fi
grep -q "'90D'" "$PROJECT/src/types/market.ts" || fail "Похоже, этап 7 не применён (в src/types/market.ts нет периода 90D). Сначала примените этап 7."

if [ -e "$BACKUP" ]; then fail "Папка $BACKUP уже есть: похоже, обновление уже применялось (вернуть как было: bash etap8/apply.sh --rollback)."; fi

PROBLEMS=()
if [ "$FORCE" = 0 ]; then
  [ "$(sha "$PROJECT/src/types/market.ts")" = "$EXPECTED_HASH_types" ] || PROBLEMS+=("src/types/market.ts отличается от версии этапа 7")
  [ "$(sha "$PROJECT/src/services/marketApi.ts")" = "$EXPECTED_HASH_marketApi" ] || PROBLEMS+=("src/services/marketApi.ts отличается от версии этапа 7")
fi
for f in "${NEW_FILES[@]}"; do [ -e "$PROJECT/$f" ] && PROBLEMS+=("файл уже существует: $f"); done
if ! grep -qF "$OLD_IMPORT" "$PROJECT/$ROUTE" && ! grep -qF "$NEW_IMPORT" "$PROJECT/$ROUTE"; then
  PROBLEMS+=("в $ROUTE нет строки импорта экрана рынка ($OLD_IMPORT), менять нечего")
fi
if [ "${#PROBLEMS[@]}" -gt 0 ]; then
  fail "Проект отличается от ожидаемого, поэтому я ничего не заменяю:" "${PROBLEMS[@]}"     "" "Если вы сами меняли эти файлы, пришлите их мне. Если уверены, что можно заменить, запустите с --force: копии сохранятся."
fi

# ---------------- применение ----------------
echo "[1/4] Сохраняю копии заменяемых файлов в $BACKUP"
mkdir -p "$BACKUP"
for f in "${REPLACED[@]}" "$ROUTE"; do
  mkdir -p "$BACKUP/$(dirname "$f")"
  cp "$PROJECT/$f" "$BACKUP/$f"
done

echo "[2/4] Копирую новые и обновлённые файлы"
for f in "${REPLACED[@]}" "${NEW_FILES[@]}"; do
  mkdir -p "$PROJECT/$(dirname "$f")"
  cp "$KIT_DIR/files/$f" "$PROJECT/$f"
done

echo "[3/4] Подключаю новый экран рынка в $ROUTE (меняется одна строка импорта)"
PROJECT_ROUTE="$PROJECT/$ROUTE" node -e "
const fs = require('fs');
const p = process.env.PROJECT_ROUTE;
const s = fs.readFileSync(p, 'utf8');
const from = \"'../../src/screens/MarketsScreen'\";
const to = \"'../../src/screens/MarketsExplorerScreen'\";
if (s.includes(to)) { console.log('  уже подключено'); process.exit(0); }
if (s.split(from).length !== 2) { console.error('  не удалось найти строку импорта ровно один раз'); process.exit(1); }
fs.writeFileSync(p, s.replace(from, to));
" || { echo "  Не удалось изменить маршрут. Откатываю."; bash "$0" --rollback "$PROJECT" >/dev/null; exit 1; }

echo "[4/4] Проверка типов TypeScript по настоящим библиотекам:"
if (cd "$PROJECT" && npx tsc --noEmit); then
  echo "  Ошибок типов нет."
else
  echo "  ВНИМАНИЕ: есть ошибки типов (список выше). Скопируйте его и пришлите мне. Вернуть как было: bash etap8/apply.sh --rollback"
fi

echo
echo "Готово. Старые версии файлов лежат в $BACKUP"
echo "Старый экран рынка (src/screens/MarketsScreen.tsx) не удалялся и не менялся: он просто больше не подключён."
echo "Запуск (с очисткой кэша):"
echo "  cd $PROJECT"
echo "  npx expo start --tunnel --clear"
