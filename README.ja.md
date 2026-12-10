<div align="center">

# UbuntuProot

**Python か Node.js しか動かせないホストを Linux の「VPS」に。ファイル1つ、root 権限も Docker も不要。**

[English](README.md) · **日本語**

</div>

UbuntuProot は、[Pterodactyl](https://pterodactyl.io/) や [Pelican](https://pelican.dev/) などのホスティングパネルの
Python・Node.js サーバーや任意の Linux マシンの中で、Ubuntu・Debian・Alpine・Arch・Fedora などの本物の Linux を
[PRoot](https://proot-me.github.io/) で動かします。割り当てられた1つのポートで SSH・SFTP・ブラウザ用ターミナルが使え、
パネルのコンソールは root シェルになります。

同じ機能の2つのバージョンがあります。サーバーで動かせる方を使ってください：

| バージョン | ファイル | 必要なもの |
|---|---|---|
| Python | [`UbuntuProot.pyz`](https://github.com/sosuku325/UbuntuProot/releases/latest/download/UbuntuProot.pyz) | Python 3.7 以上 |
| Node.js | [`UbuntuProot.js`](https://github.com/sosuku325/UbuntuProot/releases/latest/download/UbuntuProot.js) | Node.js 18 以上 |

どちらも同じ `.env` と `vps/` フォルダを使うので、いつでも入れ替えられます。

## 特長

- **ファイル1つ、ポート1つ。** SSH、SFTP/scp、ポート転送、Web ターミナルが同じポートを共有します。
- **自分の上限を表示。** `free`、`top`、`htop`、`nproc`、`lscpu`、`neofetch` は、ホストではなくサーバーのメモリと
  CPU の上限を表示します。例：256 MiB、CPU 1個の 20%。
- **新旧ほぼすべてのディストリビューション。** `OS` にはどのコンテナイメージでも指定できます：`ubuntu:26.04` 〜
  `ubuntu:12.04`、`debian:13` 〜 `debian:8`、`alpine`、`archlinux`、`fedora`、`rockylinux`、`almalinux`、`centos`、
  `opensuse/leap`、`kalilinux/kali-rolling` など。
- **サポート終了のリリースでもパッケージを入れられる。** サポートが終わった Debian・Ubuntu・CentOS は、パッケージの
  取得先をアーカイブへ自動で切り替えます。`apt` は失敗したダウンロードをやり直します。
- **必要なものは自動でダウンロード。** PRoot、ttyd、OS、Python 版ではさらに paramiko。公開されているチェックサムは照合し、
  取得に失敗したら別の取得先を使います。
- **設定は `.env` だけ。** 初回の起動で、すべての設定を書いた `.env` が作られます。
- **サーバーとして自然に動く。** `nohup` のジョブはログアウト後も動き続け、`/etc/rc.local` は毎回の起動時に実行されます。
  Ctrl+C、ジョブ制御、ウィンドウサイズの変更も使えます。
- **セキュリティに配慮。** SSH のログイン失敗が続く接続元はブロックし、パッケージの署名検証は有効のまま、パスワードは表示しません。

## 動作要件

- x86_64、arm64、armv7、armv6、i686、riscv64、loongarch64 の Linux。riscv64 と loongarch64 には ttyd がないため
  Web ターミナルは使えず、Node.js 版では SSH とコンソールも端末なしで動くので、全画面のプログラムは使えません。
- Python 3.7 以上、または Node.js 18 以上。初回起動時はインターネット接続が必要です。
- **メモリ：** 256 MB で足ります。待機中は Python 版が約 45 MB、Node.js 版が約 75〜90 MB です。
- **ディスク：** 本体は Python 版が paramiko 込みで約 30 MB、Node.js 版が約 4 MB。これに OS の分が加わります：
  Alpine 約 10 MB、Ubuntu 約 110 MB、Debian 約 120 MB。

## ホスティングパネルでのはじめかた

1. **Python** か **Node.js** のサーバーを作り、それに合ったファイルをアップロードします。
2. 実行するファイルを指定します。たとえば Pterodactyl では **Startup** で：
   - Python の egg：*App py file* を `UbuntuProot.pyz` に。`.py` で終わる名前しか受け付けない場合は、
     ファイル名を `UbuntuProot.py` に変えてください。
   - Node.js の egg：*Main file* を `UbuntuProot.js` に。
3. サーバーを起動します。初回は `.env` を作って止まります：

   ```ini
   # UbuntuProot settings: restart the server after a change
   # Any container image, such as debian:13 or alpine
   OS=ubuntu:26.04
   HOSTNAME=myvps
   # Required: root's password for SSH, SFTP and the web terminal
   PASSWORD=
   # Empty: the panel's SERVER_PORT. Elsewhere: the port to use
   PORT=
   # Empty: the host's DNS. Example: 1.1.1.1,8.8.8.8
   DNS=
   ```

4. `.env` の `PASSWORD` を書いて、もう一度起動します。すべてをダウンロードします。通常1分以内です：

   ```text
   [vps] Installing paramiko…
   [vps] Downloading PRoot…
   [vps] Downloading ubuntu:26.04 (amd64, 42 MB)…
   [vps] Downloading ttyd…
   [vps] Inside the VPS, free, top and similar tools show its limits: 256 MiB memory, 1 CPU at 20%.
   [vps] Ready: Ubuntu 26.04.1 LTS. SSH/SFTP: ssh root@203.0.113.10 -p 25565  Web: http://203.0.113.10:25565
   [vps] This console is a root shell of the VPS: type commands here.
   ```

   Node.js 版では最初の行は出ません。
5. `ssh root@<アドレス> -p <ポート>` で接続するか、ブラウザで `http://<アドレス>:<ポート>` を開くか、
   パネルのコンソールにコマンドを入力します。

パネルを使わない Linux では、専用のフォルダで `python3 UbuntuProot.pyz` か `node UbuntuProot.js` を実行し、
作られた `.env` に `PORT` も書きます。

## 設定ファイル `.env`

| 設定 | 必須 | 内容 |
|---|---|---|
| `OS` | はい | インストールするシステム。[OS の選び方](#os-の選び方)を参照。 |
| `HOSTNAME` | はい | VPS 内のホスト名。プロンプト、`hostname`、`/etc/hostname` に使います。 |
| `PASSWORD` | はい | SSH・SFTP・Web ターミナルで使う `root` のパスワード。 |
| `PORT` | パネルが `SERVER_PORT` を渡すなら不要 | SSH と Web ターミナルのポート。書かなければ、Pterodactyl や Pelican が渡す `SERVER_PORT`。 |
| `DNS` | いいえ | DNS サーバーをカンマ区切りで。例：`1.1.1.1,8.8.8.8`。書かなければホストの DNS。 |

`.env` は UTF-8 で保存してください。空白のあとの `#` から先はコメントになるので、そうした `#` を含む値は
引用符で囲みます。設定の問題は起動時にまとめて表示され、設定名の打ち間違いには候補が出ます。

## OS の選び方

`OS` には `docker pull` と同じ形式のイメージ名を書きます。Docker 自体は不要です。

| 系統 | 例 |
|---|---|
| Ubuntu | `ubuntu:26.04` `ubuntu:24.04` `ubuntu:22.04` `ubuntu:20.04` `ubuntu:18.04` `ubuntu:16.04` `ubuntu:14.04` |
| Debian | `debian:13` `debian:12` `debian:11` `debian:10` `debian:9` `debian:8` `debian:sid` |
| Alpine | `alpine` `alpine:3.22` `alpine:3.12` |
| Arch Linux | `archlinux`、x86_64 のみ |
| Red Hat 系 | `fedora` `rockylinux:9` `almalinux:9` `centos:7` `amazonlinux:2023` |
| その他 | `opensuse/leap:15.6` `opensuse/tumbleweed` `kalilinux/kali-rolling` |

- イメージは Docker Hub から取得し、Docker Hub が匿名ダウンロードを制限しているときは Google のミラー `mirror.gcr.io` を
  使います。`ghcr.io/owner/image:tag` や `quay.io/…` など、他のレジストリも使えます。
- CPU に合ったビルドを自動で選びます。
- root ファイルシステムの tar の URL `https://…/rootfs.tar.xz` や、tar のパスも指定できます。相対パスは
  `UbuntuProot.pyz` / `UbuntuProot.js` のあるフォルダが基準です。
- 別のシステムに切り替えるには、`vps/rootfs` を削除してから `OS` を変えます。VPS の中身はすべて消えます。
  `OS` がインストール済みのシステムと違うあいだは、UbuntuProot は起動しません。

[動作確認済みのシステム](#動作確認済みのシステム)も参照してください。

## 接続方法

| | 方法 |
|---|---|
| SSH | `ssh root@<アドレス> -p <ポート>`。パスワードか、`/root/.ssh/authorized_keys` の鍵 |
| SFTP | FileZilla、WinSCP、`sftp -P <ポート> root@<アドレス>`、`scp -P <ポート> …` |
| Web ターミナル | `http://<アドレス>:<ポート>` を開き、`root` でログイン |
| パネルのコンソール | パネルのコンソールにコマンドを入力。root で実行されます |
| ポート転送 | `ssh -L 8080:127.0.0.1:80 root@<アドレス> -p <ポート>` で VPS 内のサービスに届きます |

パネルのコンソールは1行ずつ送信し、出力も行単位でしか表示しないため、`vim` や `top` などの全画面のプログラムや
Ctrl+C には SSH か Web ターミナルを使ってください。

## プログラムを動かし続ける

PRoot の中には systemd がないので、`systemctl enable` は効きません。代わりに：

- **ログアウトしても動かし続ける：** `nohup python3 bot.py > bot.log 2>&1 &`
- **サーバーの起動ごとに自動で起動する：** `/etc/rc.local` を書いて実行権限を付けます。

  ```sh
  #!/bin/sh
  cd /root/mybot && nohup python3 bot.py > bot.log 2>&1 &
  exit 0
  ```

  ```sh
  chmod +x /etc/rc.local
  ```

  毎回の起動時に root で実行され、出力は `/var/log/rc.local.log` に残ります。

サーバーを停止すると、VPS 内のプログラムもすべて止まります。

## ファイル構成

```text
UbuntuProot.pyz または UbuntuProot.js
.env                  設定。初回の起動で作られます
vps/                  UbuntuProot が作るものはすべてここ
├── rootfs/           VPS の "/"。パネルのファイルマネージャーからも触れます
├── bin/              proot と ttyd
├── python/           Python 版の paramiko。Python のバージョンごと
├── keys/             SSH のホスト鍵
├── run/              ソケット、ログ、一時ファイル
└── state.json        インストールしたシステムと日時
```

PRoot や ttyd を更新するには `vps/bin/` から削除します。次回の起動時に最新版をダウンロードします。

## できないこと

root 権限なしでコンテナ内で動かすための制限です：

- **systemd や `systemctl` は使えません。** `nohup` か `/etc/rc.local` を使ってください。
- **カーネルのホスト名は変わりません。** プロンプト、`hostname`、`/etc/hostname`、`/etc/hosts` は `HOSTNAME` に
  なりますが、`uname -n` はコンテナの名前のままです。
- **ディスク容量と起動時間はホストのものです。** ディスクの上限はパネルが外側で制限していてコンテナには
  知らされないため、`df` はホストのディスクを表示し、`uptime` はマシンの起動時間を表示します。
- **カーネルに直接問い合わせるツールもあります。** Alpine の BusyBox の `free` と `nproc` はホストのメモリと CPU を
  表示します。`apk add procps-ng coreutils` で上限を表示する版が入ります。
- **外から届くのは割り当てられたポートだけです。** 他のポートには `ssh -L` を使うか、パネルでポートを追加してください。
- **`ping`、Docker、カーネルモジュール、ファイアウォールの設定は使えません。** コンテナにない権限が必要です。
- **システムコールを大量に使うプログラムは PRoot の下では遅くなります。**
- **CentOS 6 や Debian 7 などのとても古いシステムは、新しいカーネルでは起動しないことがあります。** エラーで案内します。
- **Web ターミナルは暗号化されない HTTP です。** 信頼できないネットワークでは SSH を使うか、Cloudflare Tunnel などで
  HTTPS を前段に置いてください。

## 困ったとき

| メッセージ | 対処 |
|---|---|
| `Please fix .env: …` | 表示された問題を直して、起動し直してください。 |
| `.env must be saved as UTF-8` | UTF-8 で保存してください。パネルのファイルエディタは UTF-8 で保存します。 |
| `UbuntuProot needs Node.js 18 or newer` | パネルで新しい Node.js を選ぶか、Python 版を使ってください。Pterodactyl では *Startup* → *Docker Image* で選べます。 |
| `Cannot listen on port …` | サーバーに割り当てられたポートを使うか、パネルが `SERVER_PORT` を渡すなら `PORT` を空にしてください。 |
| `This VPS was installed from …` | インストール後に `OS` が変わっています。元に戻すか、`vps/rootfs` を削除して入れ直してください。 |
| `Image … was not found or is private` | Docker Hub でイメージ名とタグを確認してください。 |
| `… has no build for this CPU` | そのイメージはこの CPU に対応していません。対応する CPU がメッセージに出ます。 |
| `PRoot could not start the system` | このカーネルには古すぎるシステムです。新しいバージョンを選んでください。 |
| SSH で `REMOTE HOST IDENTIFICATION HAS CHANGED` | `vps/` を削除したなどでホスト鍵が作り直されました。`~/.ssh/known_hosts` の該当行を削除してください。 |
| 以前の出力が時刻付きなどでもう一度表示される | コンソールの再接続時にコンテナのログを再表示するパネルがあります。出力されたのは1回だけです。 |
| パネルの表示が「Starting」のまま | パネルが待つ起動完了の文字列を UbuntuProot が出さないだけで、動作に問題はありません。パネル管理者がその文字列を `Ready:` にすると直ります。Pterodactyl では egg で設定します。 |
| `UbuntuProot is already running from this folder` | Python 版か Node.js 版の別の UbuntuProot がまだ動いています。先に停止してください。 |

## しくみ

```mermaid
flowchart LR
    client["SSH / SFTP クライアント<br>ブラウザ"] -->|1つのポート| gateway["ゲートウェイ<br>SSH か HTTP か"]
    gateway -->|SSH| ssh["SSH サーバー<br>paramiko / ssh2"]
    gateway -->|HTTP| ttyd["ttyd<br>Web ターミナル"]
    console["パネルのコンソール"] --> shell
    ssh --> proot["PRoot"]
    ttyd --> proot
    proot --> shell["VPS の root シェル<br>vps/rootfs"]
```

- ゲートウェイは各接続の最初の数バイトを見て、`SSH-…` か無言なら SSH サーバーへ、HTTP リクエストなら専用のソケットの
  ttyd へ渡します。
- PRoot は `vps/rootfs` を `/` としてプログラムを動かし、本物の権限なしに root だと思わせます。ホストの `/dev`、
  `/proc`、`/sys` は共有されます。
- [LXCFS](https://github.com/lxc/lxcfs) と同じように、PRoot でホストのファイルの上に別のファイルを重ねます。
  `/proc/meminfo`、`/proc/cpuinfo`、`/proc/stat`、`/proc/loadavg` はコンテナの cgroup の上限と使用量から毎秒書き直し、
  `/sys/devices/system/cpu` には使える CPU だけを見せます。
- Node.js は端末を作れないため、Node.js 版はターミナルのセッションごとに専用の ttyd を使います。
- OS はイメージのレジストリから標準ライブラリだけで直接ダウンロードし、安全に展開します。リンクを使って
  `vps/rootfs` の外に書き込ませることはできません。

## 動作確認済みのシステム

x86_64、Linux 6.18 で、インストール、SSH でのログイン、パッケージ一覧の更新、パッケージのインストールまで
確認しました。2026年12月：

| 結果 | システム |
|---|---|
| 動作 | **Ubuntu** 27.04 開発版、26.04、24.10¹、24.04、22.04、20.04、18.04、16.04、14.04¹、12.04¹<br>**Debian** sid、13、12、11、10¹、9¹<br>**Red Hat 系** Fedora 46 プレリリース、45 ・ CentOS Stream 10 ・ Rocky Linux 10、9 ・ AlmaLinux 10、8 ・ CentOS 7¹ ・ Amazon Linux 2023<br>**その他** Alpine edge、3.25、3.12 ・ Arch Linux ・ openSUSE Tumbleweed、Leap 15.6 ・ Kali Rolling |
| 注意つきで動作 | Debian 8¹：アーカイブの署名鍵が期限切れのため、`apt-get install` に `--allow-unauthenticated` が必要です。自己責任で使ってください |
| 起動しない | Debian 7 以前、CentOS 6 以前：C ライブラリが、新しいカーネルでは無効な vsyscall のエミュレーションを必要とするため |

¹ サポート終了：パッケージの取得先をアーカイブミラーへ切り替え、有料契約が必要な取得先を無効にしました。

openSUSE は最初の `zypper refresh` でパッケージ情報を数百 MB ダウンロードします。ディスクが小さいなら Alpine か Debian を
おすすめします。

すべての機能のテストは、Pterodactyl と同じ `no-new-privileges` とメモリ上限 256 MB の環境で通りました：ログイン、端末、
`nohup` のジョブ、SFTP と scp、ポート転送、Web ターミナル、パネルのコンソール、メモリと CPU の表示、パッケージの
インストール、停止・再起動、`rc.local`。

| バージョン | 確認したバージョン |
|---|---|
| Python | 3.7〜3.15 |
| Node.js | 18、20、22、24、26 |

ARM では確認していません。ARM のサーバーでは Alpine の PRoot 5.4 を使います。5.5 は x86_64 版しか公開されていない
ためです。x86_64 上ではこの 5.4 でも Ubuntu 24.04・25.10・26.04 と Debian 13 が問題なく動きました。

## セキュリティについて

- VPS 内のものはすべて、サーバー自身のユーザーとして動きます。中の「root」は本物の root ではありません。
- 10 分以内に SSH のパスワードを 10 回間違えた接続元は、15 分間ブロックされます。Web ターミナルでの間違いは
  数えません。2 分以内にログインしない SSH 接続は切断し、1つの接続元からの同時接続は 16 まで、全体で 64 までです。
- `PASSWORD` は長くランダムなものにするか、`/root/.ssh/authorized_keys` の SSH 鍵を使ってください。このファイルの
  `from=` や `command=` などのオプションは適用されません。
- Web ターミナルは自分自身のページからの WebSocket 接続しか受け付けません。
- `PASSWORD` は ttyd に起動オプションとして渡すため、ほかの人と共有している Linux マシンでは、その人たちが
  プロセス一覧で見られます。サーバーごとにコンテナが分かれているホスティングパネルでは、この心配はありません。

## v2 からの移行

- 古い `.py` ファイルを `UbuntuProot.pyz` か `UbuntuProot.js` に置き換え、起動するファイルもそれに変えてください。
- 設定はコマンドライン引数から `.env` に移りました。
- ファイルを残すなら `rootfs/` を `vps/rootfs/` に移し、新しく入れ直すなら削除してください。どちらかをするまでは
  この案内を表示して止まります。v2 が書き込んだ安全でない apt の設定は削除されます。
- `server.key` は引き継がれるので、SSH クライアントはそのままサーバーを信頼できます。古い `proot`、`ttyd`、
  `.custom_rc` は削除して構いません。

## 開発

どちらのバージョンも同じモジュール `.py` / `.ts` に分かれています：

| モジュール | 役割 |
|---|---|
| `app` | 全体の起動と停止 |
| `config`、Python では `bootstrap` も | `.env` の読み込み。Python 版は paramiko のインストールも |
| `arch`、`binaries` | CPU の判別、PRoot と ttyd のダウンロード |
| `registry`、`rootfs`、`unpack` | OS のダウンロードと展開 |
| `guest`、`repos`、`templates` | VPS 内の設定、サポート終了リリースのパッケージ取得先 |
| `resources` | VPS から見えるメモリと CPU の上限 |
| `process`、Node.js では `pty` も | PRoot の中でのプログラムの実行。端末あり・なし |
| `gateway`、`ssh`、`sftp`、`web`、`console` | 共有ポート、SSH/SFTP、Web ターミナル、パネルのコンソール |

### Python

[`Python/ubuntuproot/`](Python/ubuntuproot) を zip にまとめたものが `UbuntuProot.pyz` で、Python がそのまま実行します。
`Python` フォルダで：

| コマンド | 用途 |
|---|---|
| `python3 -m ubuntuproot` | ソースから起動。`Python` フォルダの `.env` と `vps/` を使います |
| `python3 build.py` | `UbuntuProot.pyz` を作り直す |
| `python3 -m unittest discover -s tests/unit` | 高速なテスト：Linux、ネットワーク不要 |
| `python3 -m unittest discover -s tests/integration` | 実際のサーバーを起動するテスト：Linux、ネットワーク、OpenSSH、curl |

### Node.js

[`NodeJS/src/`](NodeJS/src) を [ssh2](https://github.com/mscdex/ssh2) と一緒に `UbuntuProot.js` にまとめています。
同梱したパッケージのライセンスはファイルの末尾にあります。`NodeJS` フォルダで、Node.js 22.18 以上を使って：

| コマンド | 用途 |
|---|---|
| `npm install` | TypeScript、esbuild、ssh2 をインストール |
| `npm run build` | `UbuntuProot.js` を作り直す |
| `npm run check` | 型チェックと、`UbuntuProot.js` が最新かどうかの確認 |
| `npm test` | 高速なテスト：Linux、ネットワーク不要 |
| `npm run test:integration` | 実際のサーバーを起動するテスト：Linux、ネットワーク、OpenSSH、curl、util-linux の `script` |

どちらの結合テストでも `UBUNTUPROOT_TEST_OS` と `UBUNTUPROOT_TEST_DISTROS` で対象のシステムを、
`UBUNTUPROOT_TEST_DIR` で作業フォルダを選べます。
`UBUNTUPROOT_TEST_NODE` は Node.js 版のサーバーを別の Node.js で動かします。

## ライセンス

[MIT](LICENSE)
