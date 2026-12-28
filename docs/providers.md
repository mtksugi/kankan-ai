# AIの接続

Mac上でサーバーを起動するアカウントに、各公式クライアントのログイン状態が必要です。まず使いたいAIだけを準備し、トップの投稿欄で選択してください。各リクエストは独立した作業用ディレクトリから開始し、テーマに保存した素材・開始時のメモ・そのAIとの履歴を渡します。

| 参加者 | 初回の準備 | 利用枠・入力 |
|---|---|---|
| ChatGPT | 公式Codex CLIをインストールし、`codex login` でChatGPTアカウントにログインする。 | CodexのChatGPTログインを指定して呼びます。既存ログインを使える公式経路として採用しました。ChatGPT Webとは利用できるモデルや口調が異なり得ます。画像はファイル添付、独自調査はWeb検索を使います。[Codexの認証](https://developers.openai.com/codex/auth/) |
| Claude | 公式Claude Codeを起動し、Claudeプランでログインする。 | `claude -p` に画像を含むメッセージを渡します。指定したローカル資料は標準のファイルツールで読みます。[Claudeプランの適用](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) |
| agy | Antigravity CLIを起動し、Googleアカウントでログインする。 | 非対話モードのJSON入力はテキストのみ対応のため、画像は一時ファイルで渡します。送信した全画像を読み取ったイベントを確認できた場合に回答を表示します。インストールしたCLIの出力形式や権限設定によっては画像の読み取りエラーになります。[入力形式](https://antigravity.google/docs/cli/headless/)・[契約枠](https://antigravity.google/docs/cli/credits) |
| Grok | Cursorの個人アカウントで下記のSDKログインを行うか、サーバーに環境変数 `CURSOR_API_KEY` を渡す。 | Cursor SDK経由でGrokを指定します。画像を直接送信し、Web検索と指定されたローカル資料の読み取りに対応します。利用枠・超過時の料金はCursorアカウントの設定に従います。[Cursor SDK](https://cursor.com/docs/sdk/typescript) |

Cursor SDKの初回ログインは、依存関係をインストールしたリポジトリ直下で実行します。ブラウザで認証すると、SDKが認証情報をMacに保存します。次回からKanKan AIで再利用できます。

```sh
node --input-type=module -e 'import {Cursor} from "@cursor/sdk"; await Cursor.auth.login({apiKeyName:"KanKan AI"})'
```

## Claude に再ログインする

「みんなの返事」で Claude の認証エラーを開き、「Claude にログイン」を押します。この Mac で `claude auth login` が起動します。ブラウザで認証し、元の会話に「Claude にログインしました」と表示されたら「もう一度試す」を押します。ログインだけでは投稿は再送されません。

認証をやめるときは、元の会話で「キャンセル」を押します。認証待ちは最長5分です。ブラウザが開かない場合は、キャンセルしてからターミナルで `claude auth login` を実行してください。

## ローカルファイルを参照する

最初の投稿または個別返信に、ファイルやフォルダの絶対パスを入れます。ホームフォルダは `~/` と書けます。たとえば次の投稿を4人に送ると、それぞれがフォルダ内を調べて答えます。

> 「~/Product/primer-english」の中を調べて、復習間隔を決めるコードの場所と仕組みを教えて。

パスは1行に単独で貼れます。文章の途中に入れるときや、同じ行に複数のパスを書くときは、それぞれを「」またはバッククォートで囲んでください。ファイルを1件指定した場合はそのファイルが対象です。個別返信で追加した資料は、その相手との会話で参照できます。最初に指定したときのファイル・フォルダの種別を保存します。移動した資料や導入前の会話の資料を使うときは、現在のパスをもう一度投稿してください。「ちょっと聞く」は質問ごとにその質問に書いたパスを参照します。各接続先には、参照した本文や検索結果が届きます。ソースコード・Markdown・設定ファイルなどの UTF-8 テキストは4人共通で読み取れます。画像を全員に見せるには投稿の画像添付を使います。

## 既定モデル

左サイドバーの「設定」で、参加者ごとに候補または「モデルIDを入力…」を選んで保存します。利用できるモデルは各アカウントの契約に従います。ChatGPT・Claude・agyは「接続先の既定」のときCLIにモデル指定を渡しません。GrokはCursor SDKがモデルIDを必要とするため、設定画面の指定、環境変数 `KANKAN_GROK_MODEL`、`grok-4.7` の順で選びます。

個別会話でモデルを指定した場合は、各回答の送信時の指定名を表示します。「接続先の既定」を選んだChatGPTでは、回答を実行するCodex App Serverのスレッド開始時のモデル名を表示し、そのターンでモデルが切り替わると表示も更新します。未指定のClaudeは応答イベントのモデル名、未指定のagy・Grokは回答と同じリクエストで得た名前を「自己申告」と示します。名前が分からなければAI名だけを表示します。以前のGrokの記録は、SDKへ渡した名前だけでは設定で指定したかどうかを判別できないため、回答時に記録された報告を使います。

個別会話の推論の深さは、Codexの `model_reasoning_effort`、Claude Code・Antigravityの `--effort`、Cursor SDKの `model.params` 内の `reasoning_effort` に渡します。「接続先の既定」では深さの指定を省略します。カスタムモデルで使える段階はモデルによって異なります。

## 契約の利用枠

「利用枠」を開くと、ChatGPTはCodexの `account/rateLimits/read`、Claudeは組み込みの `/usage` で、それぞれの契約枠を照会します。残率は報告された使用率から計算します。枠の報告がない場合や照会に失敗した場合は、各カードの公式確認先を使えます。照会結果はローカルの画面にだけ表示します。[Codex App Server](https://learn.chatgpt.com/docs/app-server)・[Claude の使用状況レポート](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusagereport)

agyのカードからは[Antigravityの公式Webアプリ](https://antigravity.google.com/)を開けます。CLIで残量を確認するときは `agy` を起動して `/usage` を入力します。GrokはCursorの既存プランではSpending、X SubscriptionではUsageを開きます。[Cursor の利用状況](https://cursor.com/help/models-and-usage/usage-limits)

## 動作を確認するとき

1. 各AIを一人ずつ選び、短いテキストを送る。表示される名前と選んだAIが一致することを確認する。
2. スクリーンショットだけを送り、画像を見て初めて分かる内容を尋ねる。agyのファイル読み取りに失敗した場合は同じテーマの他の参加者の回答を読める。
3. 最新情報について質問し、実際に調べた内容に出典リンクが付くか確かめる。検索の実行と回答中のリンクは各AI・契約で利用できる機能に依存する。

SDKやCLIのバージョンによって、回答が届く単位は異なります。未指定のChatGPTはApp Serverから届いた本文を順次表示します。明示指定のChatGPTはCodex CLIから届いたメッセージ単位で表示します。エラー時にKanKan AIが別の有料APIを呼ぶことはありません。各社側の超過課金や追加クレジットの設定は各アカウントで管理します。
