// files UbuntuProot writes, identical to Python/ubuntuproot/templates
const HEADER = '# UbuntuProot: overwritten at every start';
const APT_HEADER = '// UbuntuProot: overwritten at every start';

export function env(): string {
  return lines(
    '# UbuntuProot settings: restart the server after a change',
    '# Any container image, such as debian:13 or alpine',
    'OS=ubuntu:26.04',
    'HOSTNAME=myvps',
    "# Required: root's password for SSH, SFTP and the web terminal",
    'PASSWORD=',
    "# Empty: the panel's SERVER_PORT. Elsewhere: the port to use",
    'PORT=',
    "# Empty: the host's DNS. Example: 1.1.1.1,8.8.8.8",
    'DNS=',
  );
}

export function bashrc(short: string, full: string): string {
  return lines(
    HEADER,
    '[ -r /etc/profile ] && . /etc/profile',
    'if [ -r ~/.bash_profile ]; then . ~/.bash_profile',
    'elif [ -r ~/.bash_login ]; then . ~/.bash_login',
    'elif [ -r ~/.profile ]; then . ~/.profile',
    'fi',
    'PS1=${PS1//\\\\h/' + short + '}',
    'PS1=${PS1//\\\\H/' + full + '}',
  );
}

export function shrc(short: string, full: string): string {
  return lines(
    HEADER,
    `[ -n "\${PS1-}" ] && PS1=$(printf '%s' "$PS1" | sed -e 's/\\\\h/${short}/g' -e 's/\\\\H/${full}/g')`,
    'unset ENV',
  );
}

export function hostname(full: string): string {
  return lines(
    '#!/bin/sh',
    HEADER,
    `name='${full}'`,
    'case "${1-}" in',
    `  '' | -f | --fqdn | --long | -A | --all-fqdns) echo "$name" ;;`,
    '  -s | --short) echo "${name%%.*}" ;;',
    '  -d | --domain) case "$name" in *.*) echo "${name#*.}" ;; esac ;;',
    '  -*) for real in /usr/bin/hostname /bin/hostname; do',
    '        [ -x "$real" ] && exec "$real" "$@"',
    '      done',
    '      echo "hostname: option not supported here" >&2; exit 1 ;;',
    '  *) echo "hostname: change HOSTNAME in .env instead" >&2; exit 1 ;;',
    'esac',
  );
}

export function aptDefaults(): string {
  return lines(APT_HEADER, 'Acquire::Retries "3";');
}

export function aptConf(): string {
  return lines(APT_HEADER, 'APT::Sandbox::User "root";');
}

function lines(...content: string[]): string {
  return `${content.join('\n')}\n`;
}
