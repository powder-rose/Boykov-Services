#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname -- "${BASH_SOURCE[0]}")/.."
[[ "$EUID" == 0 ]] || { echo 'Запустите установку от root.' >&2; exit 1; }
[[ "$PWD" == /opt/boykov-services ]] || { echo 'Ожидается проект в /opt/boykov-services.' >&2; exit 1; }
[[ $# == 0 || $# == 2 ]] || {
    echo 'Использование: bash scripts/install-visit-mail.sh [отправитель получатели_через_запятую]' >&2
    exit 1
}

config_dir=/etc/boykov-services/visits-mail
config=$config_dir/mail.env
install -d -m 700 "$config_dir"
if [[ $# == 2 ]]; then
    [[ -t 0 ]] || { echo 'Для ввода пароля нужен интерактивный терминал.' >&2; exit 1; }
    candidate=$(mktemp "$config_dir/mail.env.XXXXXXXX")
    trap 'rm -f -- "$candidate"' EXIT
    python3 - "$candidate" "$1" "$2" <<'PY'
from getpass import getpass, GetPassWarning
import json
from pathlib import Path
import sys
import warnings

warnings.simplefilter('error', GetPassWarning)
password = getpass('Пароль почтового ящика Beget (ввод скрыт): ')
if not password:
    raise SystemExit('Пароль пуст.')
settings = {
    'VISITS_MAIL_FROM': sys.argv[2],
    'VISITS_MAIL_TO': sys.argv[3],
    'VISITS_MAIL_PASSWORD': password,
}
Path(sys.argv[1]).write_text(
    ''.join(f'{key}={json.dumps(value, ensure_ascii=False)}\n' for key, value in settings.items()),
    encoding='utf-8',
)
PY
    docker compose exec -T documents python -m worker.visits.mail --check < "$candidate"
    mv -f -- "$candidate" "$config"
    trap - EXIT
else
    [[ -f "$config" ]] || { echo 'Для первой установки укажите отправителя и получателей.' >&2; exit 1; }
    chmod 600 "$config"
    docker compose exec -T documents python -m worker.visits.mail --check < "$config"
fi

install -m 644 scripts/systemd/boykov-visits-mail.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now boykov-visits-mail.timer
systemctl list-timers --all boykov-visits-mail.timer
