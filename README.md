# Copilot Session Deck — Multi-SSH & Fork Tree VS Code Extension

GitHub Copilot CLI (`copilot`) を **複数のSSH接続先PC（2台以上）＋ローカル** で同時運用しやすくするための、超軽量・汎用的な VS Code 拡張機能です。

リモートPC側に重いエージェントや VS Code Server を一切インストールせず、標準の `ssh` と `~/.ssh/config` だけで **1つのVS Codeウィンドウから複数PC・複数セッション・Forkツリー・簡易ファイル編集＆Git Diff** をまとめて扱えます。

## 主な機能

1. **マルチPC セッション一覧 & Forkツリー自動可視化**
   - ローカルおよび `~/.ssh/config` の任意のSSHホスト（2台・3台…）から `~/.copilot/session-state/` を **1ホスト1SSH往復** で高速スキャン。
   - **Fork親子関係の自動推定**：`workspace.yaml` / `events.jsonl` の明示メタデータおよび共通イベント・ターンプレフィックスから親子関係と分岐ターン（例：`⑂T3`）を自動再構築。
   - **ドラッグ＆ドロップ親子リンク / 解除 / メモ・タグ・ピン留め**：サイドバー上でセッションをドラッグして手動で親子紐づけでき、各ブランチの目的メモやタグも保存可能。
   - **インタラクティブ Fork Graph (`Ctrl+Alt+G` / `Cmd+Alt+G`)**：全ホストをレーン別にSVGツリー表示（パン・ズーム・検索・Forkのみ絞り込み・会話ログ `events.jsonl` & `plan.md` 閲覧）。
2. **統合マルチターミナル & 安全なワンクリック `/fork`**
   - ホストごとに色分けされた統合ターミナルで複数セッションを並列操作。
   - すでに開いているセッションをクリックすると重複起動せず既存ターミナルへ即フォーカス。
   - **横分割（Split Side-by-Side）**：PC-1 と PC-2、あるいは親セッションとForkセッションを並べて操作。
   - **ワンクリック `/fork`**：親ターミナルを邪魔せず新しい並列ターミナルで `copilot --resume=<parent>` → `/fork <name>`（または `/fork worktree`）を実行し、作成された子セッションを自動で親の下に紐づけ。
   - **Quick Switch (`Ctrl+Alt+K` / `Cmd+Alt+K`)**：全PC横断でファジー検索して即切替。
   - オプションで `tmux` ラップ（`copilotDeck.useTmux`）に対応し、SSH切断後もセッションを維持可能。
3. **軽量リモートファイル閲覧・編集 & ネイティブ Git Diff**
   - リモートサーバ不要のカスタム `FileSystemProvider` (`copilot-ssh://`) により、セッションの作業ディレクトリをそのままサイドバーで閲覧し、VS Code標準エディタで開いて `Ctrl+S` / `Cmd+S` でSSH先へ直接保存。
   - **Git Changes & Diff**：`git status` の変更ファイルを一覧表示し、クリックで VS Code ネイティブの左右Diff（`HEAD` ↔ 編集可能なリモートファイル）を表示。

## 動作要件・軽量設計

- **依存ランタイム ゼロ**：拡張機能は単一バンドル（`dist/extension.js`）のみ。
- **クロスプラットフォーム**：手元 PC は Windows / macOS / Linux 対応（標準 `ssh` と `~/.ssh/config` を利用。Linux/macOSでは `ControlMaster` 多重化で高速動作）。
- **リモートPC要件**：SSH接続可能で、`python3` または `node`（Copilot CLI実行環境）があれば追加インストール不要。認証情報（`config.json` 等）は一切読み取りません。

## インストール & 使い方

### 1. VSIX からインストール（最短）
```bash
code --install-extension copilot-session-deck-0.1.0.vsix
```
または VS Code の拡張機能ビュー右上 `...` → `Install from VSIX...` から `.vsix` ファイルを選択します。

### 2. SSH接続先PCを登録
1. アクティビティバーの **Copilot Deck** アイコン（分岐ツリー）を開く。
2. ビュー上部の **Manage SSH Hosts** ボタンをクリック。
3. `~/.ssh/config` から自動検出されたホスト（例：`pc-1`, `pc-2`）にチェックを入れる（手動で `user@host` 追加も可）。
4. 接続先PCのセッション一覧とForkツリーが表示されます。

> **ヒント**：パスワードなし公開鍵認証（または `ssh-agent`）を `~/.ssh/config` で設定しておくと、バックグラウンドスキャンやファイル保存が完全にシームレスに動作します。

## 主な設定項目

| 設定キー | デフォルト | 説明 |
|---|---|---|
| `copilotDeck.includeLocal` | `true` | ローカルPCのセッションを含める |
| `copilotDeck.enabledSshHosts` | `[]` | 監視するSSHホスト一覧（`~/.ssh/config` エイリアス等） |
| `copilotDeck.customHosts` | `[]` | ホスト個別の `copilotHome` / `cliCommand` / `color` / `defaultCwd` 設定 |
| `copilotDeck.cliCommand` | `"copilot"` | Copilot CLI コマンド（別パスやラッパーに変更可） |
| `copilotDeck.useControlMaster` | `true` | Linux/macOS で OpenSSH ControlMaster 多重化を有効化 |
| `copilotDeck.useTmux` | `false` | リモートターミナルを名前付き `tmux` セッションでラップ |
| `copilotDeck.forkDelayMs` | `2800` | Forkターミナル起動後 `/fork` 送信までの待機ms（`0` で自動送信せず入力欄に貼り付けのみ） |
| `copilotDeck.autoRefreshSeconds` | `30` | 自動更新間隔（秒、`0` で無効） |

## 開発・ビルド

```bash
npm install
npm run typecheck
npm run test
npm run build
```
