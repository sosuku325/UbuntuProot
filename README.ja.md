<div align="center">

# UbuntuProot

**Python か Node.js しか動かせないホストを Linux の「VPS」にする — ファイル1つ・root 権限不要・Docker 不要**

[English](README.md) · **日本語**

</div>

UbuntuProot は、[Pterodactyl](https://pterodactyl.io/) の Python サーバーや Node.js サーバー（または任意の Linux マシン）の中で、
本物の Linux ディストリビューション（Ubuntu・Debian・Alpine・Arch・Fedora など）を
[PRoot](https://proot-me.github.io/) で動かします。割り当てられた1つのポートで SSH・SFTP・ブラウザ用ターミナルが使え、
パネルのコンソールはそのまま root シェルになります。

同じ機能の2つのバージョンがあります。サーバーで動かせる方を使ってください：

| バージョン | ファイル | 必要なもの |
|---|---|---|
| Python | [`UbuntuProot.pyz`](https://github.com/sosuku325/UbuntuProot-Lastest/raw/main/Python/UbuntuProot.pyz) | Python 3.7 以上 |
| Node.js | [`UbuntuProot.js`](https://github.com/sosuku325/UbuntuProot-Lastest/raw/main/NodeJS/UbuntuProot.js) | Node.js 18 以上 |

どちらも同じ `.env` を使い、VPS を同じ `vps/` フォルダに置くので、いつでも入れ替えられます。

## 特長

- **ファイル1つ・ポート1つ。** SSH、SFTP/scp、ポート転送、Web ターミナルが同じポートを共有し、接続ごとに自動で振り分けます。
- **自分の上限を表示する。** VPS の中の `free`、`top`、`htop`、`nproc`、`lscpu`、`neofetch` は、ホスト全体ではなく
  サーバーのメモリと CPU の上限（例：256 MiB、CPU 1個の 20%）を表示します。
- **最新から古いバージョンまで、ほぼすべてのディストリビューション。** コンテナイメージとして公開されているものなら動きます：
  `ubuntu:26.04` 〜 `ubuntu:12.04`、`debian:13` 〜 `debian:8`、`alpine`、`archlinux`、`fedora`、`rockylinux`、`almalinux`、
  `centos`、`opensuse/leap`、`kalilinux/kali-rolling` など。
- **サポートが終了した古いリリースでもパッケージを入れられる。** Debian・Ubuntu・CentOS の EOL リリースは
  アーカイブミラーへ自動で切り替えるので、`apt` や `yum` がそのまま使えます。古いリリースでも、
  新しいリリースと同じく `apt` が失敗したダウンロードをやり直します。
- **必要なものは全部自動でダウンロード。** PRoot、ターミナルサーバー（ttyd）、OS、Python 版ではさらに paramiko
  （Node.js 版は他に何も要りません）。配布元が SHA-256 チェックサムを公開しているものは照合し、失敗したらミラーに切り替えます。
- **設定は `.env` だけ。** プログラムを編集する必要はありません。
- **サーバーとして自然に動く。** `nohup` で起動したプログラムはログアウト後も動き続け、`/etc/rc.local` は毎回の起動時に実行されます。
  Ctrl+C、ジョブ制御、ウィンドウサイズ変更も使えます。
- **セキュリティにも配慮。** ログイン失敗が続く接続元はブロックし、パッケージの署名検証は有効のまま、パスワードは表示しません。

## 動作要件

- x86_64、arm64、armv7、armv6、i686、riscv64、loongarch64 の Linux。riscv64 と loongarch64 には ttyd がないため
  Web ターミナルは使えず、Node.js 版では SSH とコンソールも端末なしで動きます（コマンドは使えますが、全画面のプログラムは使えません）。
- Python 3.7 以上、または Node.js 18 以上。初回起動時はインターネット接続が必要です。
- **メモリ：** 256 MB で動きます（`apt` を含むすべてのテストが 256 MB 制限で通ります）。
  待機中は Python 版が約 45 MB、Node.js 版が約 75〜90 MB です。
- **ディスク：** UbuntuProot 本体で約 30 MB（Python 版、paramiko を含む）または約 4 MB（Node.js 版）、
  それに OS（Alpine 約 10 MB、Ubuntu 約 85 MB、Debian 約 120 MB）とインストールしたものの分。

## はじめかた（Pterodactyl）

1. **Python** か **Node.js** の egg でサーバーを作成します。
2. egg に合ったファイル（上の表）をダウンロードしてファイルマネージャーでアップロードし、`.env` というファイルを作ります：

   ```ini
   OS=ubuntu:24.04
   HOSTNAME=myvps
   PASSWORD=長くてランダムなパスワード
   ```

   `PORT` は書かなくて大丈夫です。サーバーに割り当てられたポートが自動で使われます。
3. **Startup** で実行するファイルを指定します：
   - Python の egg：*App py file* を `UbuntuProot.pyz` にします。`.py` で終わる名前しか受け付けないパネルでは、
     ファイル名を `UbuntuProot.py` に変えてください。そのままで動きます。
   - Node.js の egg：*Main file* を `UbuntuProot.js` にします。
4. サーバーを起動します。初回はすべてをダウンロードします（通常1分以内）：

   ```text
   [vps] Installing Python packages (paramiko)…
   [vps] Downloading PRoot…
   [vps] Downloading ubuntu:24.04 (amd64, 30 MB)…
   [vps] Downloading ttyd (web terminal)…
   [vps] Inside the VPS, free, top and similar tools show its limits: 256 MiB memory, 1 CPU (20%).
   [vps] Ready: Ubuntu 24.04.5 LTS. SSH/SFTP: ssh root@203.0.113.10 -p 25565  Web: http://203.0.113.10:25565
   [vps] This console is a root shell of the VPS: type commands here.
   ```

   Node.js 版は Python のパッケージが不要なので最初の行は出ず、SSH の端末にも ttyd を使うため
   `Downloading ttyd (terminal)…` と表示されます。
5. `ssh root@<アドレス> -p <ポート>` で接続するか、ブラウザで `http://<アドレス>:<ポート>` を開くか、
   パネルのコンソールに直接コマンドを入力します。

Pterodactyl 以外の Linux では、ファイルと `.env` を同じフォルダに置き、`.env` に `PORT` を書いて
`python3 UbuntuProot.pyz` または `node UbuntuProot.js` を実行します。

## 設定（`.env`）

| 設定 | 必須 | 内容 |
|---|---|---|
| `OS` | はい | インストールするシステム。[OS の選び方](#os-の選び方)を参照。 |
| `HOSTNAME` | はい | VPS 内で表示されるホスト名（プロンプト、`hostname`、`/etc/hostname`）。 |
| `PASSWORD` | はい | SSH・SFTP・Web ターミナルで使う `root` のパスワード。 |
| `PORT` | Pterodactyl では不要 | SSH と Web ターミナルのポート。Pterodactyl では書かなければサーバーのポート（`SERVER_PORT`）を使います。 |
| `DNS` | いいえ | DNS サーバー（カンマ区切り、例：`1.1.1.1,8.8.8.8`）。書かなければホストの DNS を使います。 |

`.env.example`（[Python](Python/.env.example)、[Node.js](NodeJS/.env.example)。中身は同じです）も参照してください。
`.env` は UTF-8 で保存してください。足りない設定や誤った設定は起動時にまとめて表示され、
設定名の打ち間違いには「もしかして…？」と候補が出ます。

## OS の選び方

`OS` には `docker pull` と同じ形式のイメージ名を書きます（Docker 自体は不要です）：

| 系統 | 例 |
|---|---|
| Ubuntu | `ubuntu:26.04` `ubuntu:24.04` `ubuntu:22.04` `ubuntu:20.04` `ubuntu:18.04` `ubuntu:16.04` `ubuntu:14.04` |
| Debian | `debian:13` `debian:12` `debian:11` `debian:10` `debian:9` `debian:8` `debian:sid` |
| Alpine | `alpine` `alpine:3.22` `alpine:3.12` |
| Arch Linux | `archlinux`（x86_64 のみ） |
| Red Hat 系 | `fedora` `rockylinux:9` `almalinux:9` `centos:7` `amazonlinux:2023` |
| その他 | `opensuse/leap:15.6` `opensuse/tumbleweed` `kalilinux/kali-rolling` |

- イメージは Docker Hub から取得し、Docker Hub が匿名ダウンロードを制限しているときは Google のミラー（`mirror.gcr.io`）を使います。
  `ghcr.io/owner/image:tag` や `quay.io/…` など、他のレジストリのイメージも使えます。
- CPU に合ったビルドを自動で選びます（x86_64、arm64、armv7、armv6、i686、riscv64、loongarch64）。
- root ファイルシステムの tar の URL（`https://…/rootfs.tar.xz`）や、`UbuntuProot.pyz` / `UbuntuProot.js` と同じ場所にある
  tar のパスも指定できます。
- 後から別のシステムに切り替えるときは、`vps/rootfs` フォルダを削除してから（VPS の中身はすべて消えます）`OS` を変更します。
  インストール済みのシステムと `OS` が食い違っている場合は、誤って消さないよう起動を止めて案内を表示します。

**動作確認済み**（x86_64、Linux 6.18）：[動作確認済みのシステム](#動作確認済みのシステム)を参照。

## 接続方法

| | 方法 |
|---|---|
| SSH | `ssh root@<アドレス> -p <ポート>` — パスワード、または `/root/.ssh/authorized_keys` の鍵 |
| SFTP | FileZilla、WinSCP、`sftp -P <ポート> root@<アドレス>`、`scp -P <ポート> …` |
| Web ターミナル | `http://<アドレス>:<ポート>` を開き、`root` でログイン |
| パネルのコンソール | Pterodactyl のコンソールにコマンドを入力（root で実行） |
| ポート転送 | `ssh -L 8080:127.0.0.1:80 root@<アドレス> -p <ポート>` で VPS 内のサービスにアクセス |

パネルのコンソールは1行ずつ送信し、行が終わるまで出力を表示しない仕様のため、全画面のプログラム（`vim`、`top` など）や
Ctrl+C を使うときは SSH か Web ターミナルを使ってください。

## プログラムを動かし続ける

PRoot の中には systemd がないため、`systemctl enable` は効きません。次のどちらかを使います：

- **ログアウトしても動かし続ける：** `nohup python3 bot.py > bot.log 2>&1 &`
- **サーバーを起動するたびに自動で起動する：** `/etc/rc.local` を書いて実行権限を付けます。

  ```sh
  #!/bin/sh
  cd /root/mybot && nohup python3 bot.py > bot.log 2>&1 &
  exit 0
  ```

  ```sh
  chmod +x /etc/rc.local
  ```

  毎回の起動時に root で実行され、出力は `/var/log/rc.local.log` に残ります。

Pterodactyl のサーバーを停止すると、VPS 内のプログラムもすべて停止します。

## ファイル構成

```text
UbuntuProot.pyz または UbuntuProot.js
.env                  設定
vps/                  UbuntuProot が作るものはすべてここ
├── rootfs/           VPS のファイル（"/"）。パネルのファイルマネージャーからも触れます
├── bin/              proot と ttyd
├── python/           Python 版の paramiko（Python のバージョンごとのフォルダ）
├── keys/             サーバーの SSH ホスト鍵
├── run/              ソケット、ログ、一時ファイル
└── state.json        インストールしたシステムと日時
```

PRoot や ttyd を更新したいときは `vps/bin/` の該当ファイルを削除すると、次回起動時に最新版をダウンロードします。

## できないこと

root 権限なしでコンテナの中で動かしていることによる制限です：

- **systemd / `systemctl` は使えません。** 上の `nohup` か `/etc/rc.local` を使ってください。
- **カーネルのホスト名は変えられません。** プロンプト、`hostname`、`/etc/hostname`、`/etc/hosts` は `HOSTNAME` になりますが、
  `uname -n` はコンテナの名前のままです。
- **ディスク容量と起動時間はホストのものです。** コンテナにはディスクの上限が知らされない（Pterodactyl が外側で制限する）ため
  `df` はホストのディスクを表示し、`uptime` はマシン自体の起動時間を表示します。
- **カーネルに直接問い合わせるツールもあります。** Alpine の BusyBox 版の `free` と `nproc` はホストのメモリと CPU を表示します。
  `apk add procps-ng coreutils` で上限を表示する版が入ります。
- **外から届くのは割り当てられたポートだけです。** VPS 内のサービスはどのポートでも待ち受けられますが、外からは
  `ssh -L` を使うか、パネルでポートを追加してください。
- **`ping`、Docker、カーネルモジュール、ファイアウォールの設定は使えません**（コンテナに権限がないため）。
- **システムコールを大量に使うプログラムは遅くなります**（PRoot の仕組み上）。
- **とても古いシステム**（CentOS 6 や Debian 7 など）は、新しいカーネルでは起動できないことがあります。その場合はエラーで案内します。
  [動作確認済みのシステム](#動作確認済みのシステム)を参照してください。
- Web ターミナルは暗号化されない HTTP です。信頼できないネットワークでは SSH を使うか、HTTPS（Cloudflare Tunnel など）を前段に置いてください。

## 困ったとき

| メッセージ | 対処 |
|---|---|
| `.env not found` | `UbuntuProot.pyz` / `UbuntuProot.js` と同じ場所に `.env` を作ってください（`.env.example` を参照）。 |
| `Please fix .env: …` | 問題点が一覧で出るので、直してから起動し直してください。 |
| `.env must be saved as UTF-8` | ファイルを UTF-8 で保存してください（パネルのファイルエディタは UTF-8 で保存します）。 |
| `UbuntuProot needs Node.js 18 or newer` | *Startup* → *Docker Image* で新しい Node.js のイメージを選ぶか、Python 版を使ってください。 |
| `Cannot listen on port …` | サーバーに割り当てられたポートを使うか、Pterodactyl では `PORT` を書かないでください。 |
| `This VPS was installed from …` | インストール後に `OS` が変わっています。元に戻すか、`vps/rootfs` を削除して入れ直してください。 |
| `Image … was not found` | Docker Hub でイメージ名とタグを確認してください。 |
| `… has no build for this CPU` | そのイメージはこの CPU に対応していません。対応している CPU がメッセージに出ます。 |
| `PRoot could not start the system` | このカーネルには古すぎるシステムです。新しいバージョンを選んでください。 |
| SSH で `REMOTE HOST IDENTIFICATION HAS CHANGED` | ホスト鍵が作り直されました（`vps/` を削除した場合など）。`~/.ssh/known_hosts` の該当行を削除してください。 |
| パネルに以前の出力がもう一度（時刻付きで）表示される | コンソールが再接続したときにコンテナのログを再表示するパネルがあります。UbuntuProot が出力したのは1回だけです。 |
| パネルの表示が「Starting」のまま | egg の「起動完了」の文字列が UbuntuProot の出力と一致していないだけで、動作には問題ありません。パネル管理者が egg の完了文字列を `Ready:` にすると直ります。 |
| `UbuntuProot is already running from this folder` | 別の UbuntuProot（Python 版か Node.js 版）がまだ動いています。先に停止してください（残ったプロセスを終了させてください）。 |

## しくみ

```mermaid
flowchart LR
    client["SSH / SFTP クライアント<br>ブラウザ"] -->|1つのポート| gateway["ゲートウェイ<br>（SSH か HTTP かを判別）"]
    gateway -->|SSH| ssh["SSH サーバー<br>（paramiko / ssh2）"]
    gateway -->|HTTP| ttyd["ttyd<br>（Web ターミナル）"]
    console["パネルのコンソール"] --> shell
    ssh --> proot["PRoot"]
    ttyd --> proot
    proot --> shell["VPS の root シェル<br>vps/rootfs"]
```

- ゲートウェイは各接続の最初の数バイトを見て、`SSH-…`（または無言）なら SSH サーバーへ、HTTP リクエストなら
  専用のソケットで待ち受けている ttyd へ渡します。
- PRoot は `vps/rootfs` を `/` としてプログラムを動かし、本物の権限なしに root だと思わせます。ホストの `/dev`、`/proc`、`/sys` は VPS と共有されます。
- さらに PRoot でいくつかのファイルをホストのものの上に重ねます（コンテナ向けの [LXCFS](https://github.com/lxc/lxcfs) と同じ考え方です）。
  `/proc/meminfo`、`/proc/cpuinfo`、`/proc/stat`、`/proc/loadavg` はコンテナの cgroup の上限と使用量から毎秒書き直し、
  `/sys/devices/system/cpu` にはサーバーが使える CPU だけを見せます。
- Node.js は自分では端末（PTY）を作れないため、Node.js 版はターミナルのセッションごとに専用の ttyd（Web ターミナルと同じプログラム）を使います。
- OS はイメージのレジストリから言語の標準ライブラリだけで直接ダウンロードし、安全に展開します
  （リンクを使って `vps/rootfs` の外に書き込ませることはできません）。

## 動作確認済みのシステム

インストール → SSH でログイン → パッケージ一覧の更新 → パッケージのインストール、まで確認しました（x86_64、Linux 6.18、2026年12月）：

| 結果 | システム |
|---|---|
| 動作 | **Ubuntu** 27.04（開発版）、26.04、24.10¹、24.04、22.04、20.04、18.04、16.04、14.04¹、12.04¹<br>**Debian** sid、13、12、11、10¹、9¹<br>**Red Hat 系** Fedora 46（プレリリース）、45 ・ CentOS Stream 10 ・ Rocky Linux 10、9 ・ AlmaLinux 10、8 ・ CentOS 7¹ ・ Amazon Linux 2023<br>**その他** Alpine edge、3.25、3.12 ・ Arch Linux ・ openSUSE Tumbleweed、Leap 15.6 ・ Kali Rolling |
| 注意つきで動作 | Debian 8¹：アーカイブの署名鍵が期限切れのため、`apt-get install` に `--allow-unauthenticated` が必要です（リスクを理解したうえで使ってください） |
| 起動しない | Debian 7 以前、CentOS 6 以前：C ライブラリが、新しいカーネルでは無効になっている機能（vsyscall のエミュレーション）を必要とするため |

¹ サポートが終了したリリース：パッケージの取得先を自動で調整しました（アーカイブミラーへの切り替え、有料契約が必要な取得先の無効化）。

openSUSE は最初の `zypper refresh` でパッケージ情報を数百 MB ダウンロードします。ディスクが小さいプランでは Alpine か Debian をおすすめします。

すべての機能のテスト（ログイン、端末、`nohup` のジョブ、SFTP と scp、ポート転送、Web ターミナル、パネルのコンソール、
メモリと CPU の表示、パッケージのインストール、停止・再起動と `rc.local`）は、Pterodactyl と同じ `no-new-privileges` と
メモリ制限 256 MB の環境で通りました：

| バージョン | 確認したバージョン |
|---|---|
| Python | 3.10、3.11、3.12（コード自体は 3.7 以上に対応） |
| Node.js | 18、20、22、24、26 |

ARM では確認していません。ARM のサーバーでは Alpine の PRoot 5.4 を使います（5.5 は x86_64 版しか公開されていないため）。
この PRoot 5.4 でも、x86_64 上で Ubuntu 24.04・25.10・26.04 と Debian 13 が問題なく動きました。

## セキュリティについて

- VPS 内のものはすべて Pterodactyl サーバー自身のユーザーとして動きます。中の「root」は本物の root ではありません。
- 10 分以内にパスワードを 10 回間違えた接続元は、15 分間ブロックされます。2 分以内にログインしない SSH 接続は切断します。
- `PASSWORD` は長くランダムなものにするか、SSH 鍵（`/root/.ssh/authorized_keys`）を使ってください。
- Web ターミナルは自分自身のページからの WebSocket 接続しか受け付けません（他サイトからの接続は拒否します）。

## v2 からの移行

- 古い `.py` ファイルを `UbuntuProot.pyz`（または `UbuntuProot.js`）に置き換え、起動するファイルもそれに変更してください。
- 設定はコマンドライン引数から `.env` に移りました。上の表を参照してください。
- ファイルを残したい場合は `rootfs/` を `vps/rootfs/` に移動してください（`rootfs/` が残っているとこの案内を表示して止まります）。
  新しく入れ直す場合は削除してください。v2 が書き込んでいた安全でない apt の設定は自動で削除されます。
- `server.key` は引き継がれるので、SSH クライアントはそのままサーバーを信頼できます。古い `proot`、`ttyd`、`.custom_rc` は削除して構いません。

## 開発

どちらのバージョンも同じモジュール（`.py` / `.ts`）に分かれています：

| モジュール | 役割 |
|---|---|
| `app` | 全体の起動と停止 |
| `bootstrap`（Python）、`config` | `.env` の読み込み。Python 版は paramiko のインストールも |
| `arch`、`binaries` | CPU の判別、PRoot と ttyd のダウンロード |
| `registry`、`rootfs`、`unpack` | OS のダウンロードと展開 |
| `guest`、`repos`、`templates` | VPS 内の設定、サポート終了リリースのパッケージ取得先 |
| `resources` | VPS から見えるメモリと CPU の上限 |
| `process`、`pty`（Node.js） | PRoot の中でのプログラムの実行（端末あり・なし） |
| `gateway`、`ssh`、`sftp`、`web`、`console` | 共有ポート、SSH/SFTP、Web ターミナル、パネルのコンソール |

### Python

パッケージ [`Python/ubuntuproot/`](Python/ubuntuproot) を zip にまとめたものが `UbuntuProot.pyz` で、Python がそのまま実行できます。
以下は `Python` フォルダで実行します：

| コマンド | 用途 |
|---|---|
| `python3 -m ubuntuproot` | ソースから直接起動（`Python` フォルダの `.env` と `vps/` を使用） |
| `python3 build.py` | ソースを変更したあとに `UbuntuProot.pyz` を作り直す |
| `python3 -m unittest discover -s tests/unit` | 高速なテスト（Linux、ネットワーク不要） |
| `python3 -m unittest discover -s tests/integration` | 実際にサーバーを起動して接続するテスト（Linux、ネットワーク、OpenSSH、curl が必要） |

### Node.js

[`NodeJS/src/`](NodeJS/src) の TypeScript を、SSH ライブラリ [ssh2](https://github.com/mscdex/ssh2) と一緒に
`UbuntuProot.js` にまとめています。同梱したパッケージのライセンスはファイルの末尾にあります。
以下は `NodeJS` フォルダで実行します（TypeScript をそのまま実行できる Node.js 22.18 以上が必要です）：

| コマンド | 用途 |
|---|---|
| `npm install` | 開発用のツール（TypeScript、esbuild、ssh2）をインストール |
| `npm run build` | ソースを変更したあとに `UbuntuProot.js` を作り直す |
| `npm run check` | 型チェックと、`UbuntuProot.js` が最新かどうかの確認 |
| `npm test` | 高速なテスト（Linux、ネットワーク不要） |
| `npm run test:integration` | 実際にサーバーを起動して接続するテスト（Linux、ネットワーク、OpenSSH、curl、util-linux の `script` が必要） |

結合テストでは `UBUNTUPROOT_TEST_OS` と `UBUNTUPROOT_TEST_DISTROS` で対象のシステムを、
`UBUNTUPROOT_TEST_NODE` でサーバーを動かす Node.js を選べます。

## ライセンス

[MIT](LICENSE)
