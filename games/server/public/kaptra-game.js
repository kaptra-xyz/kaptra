/*! Kaptra game client for web games (itch.io HTML5, Phaser, PixiJS, plain JS). Apache-2.0.
 *
 *   <script src="kaptra-game.js"></script>
 *   const kaptra = new KaptraGame({ server: "https://your-game-server.example" });
 *   await kaptra.loginGuest();                 // remembers the player on this device
 *   kaptra.onBalance(b => coinsLabel.textContent = b);
 *   await kaptra.earn("level_complete");       // reward from kaptra-game.json
 *   await kaptra.buy("extra_life");            // item from kaptra-game.json
 *
 * The game never holds a key or a secret: it only has the player's session token.
 */
(function (root) {
  "use strict";

  function randomId() {
    var a = new Uint8Array(24);
    (root.crypto || root.msCrypto).getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }

  function KaptraGame(opts) {
    if (!(this instanceof KaptraGame)) return new KaptraGame(opts);
    opts = opts || {};
    if (!opts.server) throw new Error("KaptraGame: pass { server: 'https://...' }");
    this.server = String(opts.server).replace(/\/+$/, "");
    this.storageKey = opts.storageKey || "kaptra-game";
    this.token = null;
    this.player = null;
    this.info = null;
    this.lastBalance = null;
    this._listeners = [];
    try { var saved = JSON.parse(root.localStorage.getItem(this.storageKey) || "{}"); this.token = saved.token || null; this.player = saved.player || null; } catch (e) {}
  }

  KaptraGame.prototype._save = function (extra) {
    try {
      var saved = JSON.parse(root.localStorage.getItem(this.storageKey) || "{}");
      for (var k in extra) saved[k] = extra[k];
      root.localStorage.setItem(this.storageKey, JSON.stringify(saved));
      return saved;
    } catch (e) { return extra; }
  };

  KaptraGame.prototype._call = function (method, path, body) {
    var self = this;
    var headers = { "Content-Type": "application/json" };
    if (self.token) headers.Authorization = "Bearer " + self.token;
    return fetch(self.server + path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (data) {
          if (!r.ok) {
            var err = new Error(data.message || ("HTTP " + r.status));
            err.code = data.error || "http_" + r.status;
            err.status = r.status;
            throw err;
          }
          return data;
        });
      });
  };

  KaptraGame.prototype._emit = function (balance) {
    if (balance === undefined || balance === null) return;
    this.lastBalance = balance;
    for (var i = 0; i < this._listeners.length; i++) { try { this._listeners[i](balance); } catch (e) {} }
  };

  /** Calls fn(balanceString) whenever the balance changes. */
  KaptraGame.prototype.onBalance = function (fn) { this._listeners.push(fn); if (this.lastBalance !== null) fn(this.lastBalance); return this; };

  /** Currency name, symbol, rewards and items, as the server's kaptra-game.json says. */
  KaptraGame.prototype.loadInfo = function () {
    var self = this;
    return self._call("GET", "/v1/info").then(function (i) { self.info = i; return i; });
  };

  /** Logs in as a guest tied to this device (a random id kept in localStorage). */
  KaptraGame.prototype.loginGuest = function () {
    var self = this;
    var saved = self._save({});
    var deviceId = saved.deviceId || randomId();
    return self._call("POST", "/v1/session/guest", { deviceId: deviceId }).then(function (s) {
      self.token = s.token; self.player = s.player;
      self._save({ deviceId: deviceId, token: s.token, player: s.player });
      return self.balance().then(function () { return s; });
    });
  };

  /** Uses a token your own backend got from POST /v1/session (for games with accounts). */
  KaptraGame.prototype.useToken = function (token) {
    this.token = token;
    this._save({ token: token });
    return this.balance();
  };

  KaptraGame.prototype.balance = function () {
    var self = this;
    return self._call("GET", "/v1/balance").then(function (b) { self._emit(b.balance); return b; });
  };

  KaptraGame.prototype.earn = function (reward) {
    var self = this;
    return self._call("POST", "/v1/earn", { reward: reward }).then(function (r) { self._emit(r.balance); return r; });
  };

  KaptraGame.prototype.buy = function (item) {
    var self = this;
    return self._call("POST", "/v1/buy", { item: item }).then(function (r) { self._emit(r.balance); return r; });
  };

  KaptraGame.prototype.spend = function (amount, reason) {
    var self = this;
    return self._call("POST", "/v1/spend", { amount: String(amount), reason: reason || "" }).then(function (r) { self._emit(r.balance); return r; });
  };

  KaptraGame.prototype.withdraw = function (toAddress, amount) {
    var self = this;
    return self._call("POST", "/v1/withdraw", { to: toAddress, amount: String(amount) }).then(function (r) { self._emit(r.balance); return r; });
  };

  KaptraGame.prototype.logout = function () {
    this.token = null; this.player = null; this.lastBalance = null;
    this._save({ token: null, player: null });
  };

  if (typeof module === "object" && module.exports) module.exports = KaptraGame;
  root.KaptraGame = KaptraGame;
})(typeof window !== "undefined" ? window : globalThis);
