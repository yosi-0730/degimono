# ラズパイ在庫管理システム

部品の入出庫と発注を管理するシステム。ラズパイの Node-RED で画面と API を動かし、M5StickC からの出庫を MQTT で受け取る。

- 仕様: `docs/仕様書.md`（第6章が最新方針）
- ラズパイの構築・運用: `docs/ラズパイ運用手順書.md`
- M5 との通信（MQTT のトピックと中身、M5 の画面に出すもの）: `docs/M5通信仕様.md`
- フローの中身: `raspi/nodered/README.md`

## 構成

| 部分 | 内容 |
|---|---|
| 画面・API | Node-RED（ポート1880）。フローは `raspi/nodered/make_flows.js` で作る |
| データ | Node-RED のグローバルコンテキスト（ファイルに保存。DB は使わない） |
| MQTT ブローカー | 公開ブローカー `broker.emqx.io:1883`（デモ用。ラズパイの Mosquitto も試験用に残している） |
| M5StickC | QR を読んで出庫を MQTT で送る。発注点以下の通知を受けて表示する |

## 画面

| URL | 内容 |
|---|---|
| `http://<ラズパイIP>:1880/app` | 入出庫管理（部品検索・工場配置図・発注登録・入庫登録）／発注管理一覧（未発注・入荷待ち・単価未確定）／管理（部品登録・部品の編集と削除・社員） |
| `http://<ラズパイIP>:1880/m5-dummy` | M5StickC のダミー画面（QR 読み取り → 出庫の流れを再現。発注点以下の通知も表示） |
| `http://<ラズパイIP>:1880/download/history.csv` | 入出庫履歴 CSV（UTF-8 BOM 付き） |

今のラズパイは `192.168.50.2`（PC と LAN ケーブルで直結）。

## 開発の流れ

`raspi/web/index.html`、`raspi/web/m5_dummy.html`、`raspi/nodered/make_flows.js` を直したら、`raspi/nodered` フォルダで次を実行する。

```bash
node make_flows.js     # flows.json を作る
node deploy.js         # ラズパイの Node-RED に入れる
```

## ファイル構成

```text
raspi/                     ラズパイで動かすもの
  nodered/                 Node-RED のフロー（make_flows.js が正）と deploy.js
  web/                     画面（index.html: 入出庫管理・発注管理、m5_dummy.html: M5StickC のダミー画面）
  docker-compose.yml       Mosquitto（試験用の MQTT ブローカー）
  mosquitto/               Mosquitto の設定
m5/                        M5StickC で動かすもの
  checkout/                出庫プログラム（UIFlow2）。名前は「種類_月-日.m5f2」で、日付がいちばん新しいものが最新
  font/                    自作フォント用の文字一覧
  samples/                 Arduino のサンプル（出庫の送信、通知の表示）
tools/                     QR コードの HTML を作るスクリプト（出力は tools/qr_output/）
docs/                      仕様書、運用手順書、作業記録
```

## これまでの経緯

2026-10-28 まで Flask + SQLite で作っていた（`app.py`）。Node-RED 版に移り、Flask 版は削除した。必要になったら git の最初のコミット `7e9ff6c` から取り出せる。
