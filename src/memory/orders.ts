// SPDX-License-Identifier: MIT
//
// Standing orders: what the person told their agents to always or never do, and the check of a tool call
// (docs/standing-orders.md).

import { evaluate, ORDER_LIMIT, ordersEnabled, parseRule, type Decision, type Order, type OrderState, type ToolCall, withheld } from "../orders";
import { admitConversation, wallOf, type Tracked } from "../walls";
import { can, type Client, readsProjects } from "../scopes";
import { newId } from "../ids";
import { ForbiddenError, fnv1a, iso, toOrder } from "./shared";
import { Part } from "./part";

export class Orders extends Part {
  // Rules the person stated, checked against tool calls (src/orders.ts). On by default; STANDING_ORDERS=off turns them off.

  private requireOrders(): void {
    if (!ordersEnabled(this.memory.flagEnv())) throw new Error("standing orders are off (STANDING_ORDERS is not on)");
  }

  /** Changes whenever an order changes, for the bundle's ETag. */
  private ordersVersion(): string {
    return this.memory.meta("orders_version") ?? "0";
  }

  bumpOrders(): void {
    this.memory.setMeta("orders_version", String(Number(this.ordersVersion()) + 1));
  }

  /** The scopes orders may be told from. For a call from an agent's conversation walls rule 2 holds, as for notes. */
  private orderScopes(client: Client, scopes: string[], track?: Tracked): { scopes: string[]; notices: string[] } {
    const readable = scopes.filter((s) => can(client, "read", s));
    return track ? admitConversation(readable, this.memory.projectWalls.seenWalls(client, track, Date.now()), this.memory.projectWalls.walls()) : { scopes: readable, notices: [] };
  }

  /**
   * Orders in the given scopes the client may read, oldest first. With `track` (an agent's
   * conversation) a project behind another wall is left out, and the active ones count as given.
   * Without scopes: every order the client may read, also of a project that holds nothing else.
   */
  listOrders(client: Client, scopes: string[] | null, track?: Tracked): { version: string; orders: (Order & { strikes: number })[]; notices?: string[] } {
    this.memory.userId(client);
    this.requireOrders();
    scopes ??= this.sql.exec("SELECT DISTINCT scope FROM orders").toArray().map((r) => String(r.scope));
    const { scopes: readable, notices } = this.orderScopes(client, scopes, track);
    const rows = this.sql
      .exec(
        `SELECT o.*, (SELECT COUNT(*) FROM order_strikes s WHERE s.order_id = o.id) AS strikes FROM orders o
         WHERE o.scope IN (SELECT value FROM json_each(?)) ORDER BY o.created_at, o.id`,
        JSON.stringify(readable),
      )
      .toArray();
    if (track) this.memory.projectWalls.recordReads(client, track, rows.filter((r) => r.state === "active").map((r) => String(r.scope)), Date.now());
    // The counter runs over every project, so only a client that reads them all gets it.
    const version = readsProjects(client) ? this.ordersVersion() : fnv1a(JSON.stringify(rows.map((r) => [r.id, r.state, r.updated_at])));
    return { version, orders: rows.map((r) => ({ ...toOrder(r), strikes: Number(r.strikes) })), ...(notices.length ? { notices } : {}) };
  }

  /**
   * Stores an order. An agent's order is only checked once the person activates it,
   * unless it carries the person's own words (state "active").
   */
  addOrder(client: Client, input: { scope: string; rule: unknown; state?: OrderState }): Order {
    this.memory.userId(client);
    this.requireOrders();
    if (input.scope !== "profile" && !input.scope.startsWith("project:")) throw new Error("scope must be profile or a project");
    if (!can(client, "write", input.scope)) throw new ForbiddenError(input.scope);
    const rule = parseRule(input.rule);
    const state = input.state ?? "proposed";
    if (state !== "active" && state !== "proposed") throw new Error("state must be active or proposed");
    const count = Number(this.sql.exec("SELECT COUNT(*) AS n FROM orders").toArray()[0]!.n);
    if (count >= ORDER_LIMIT) throw new Error(`the limit is ${ORDER_LIMIT} standing orders`);
    const now = Date.now();
    const id = `ord_${newId()}`;
    this.sql.exec(
      "INSERT INTO orders (id, scope, says, action, rule, state, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, input.scope, rule.says, rule.action, JSON.stringify(rule.when), state, client.id, now, now,
    );
    this.bumpOrders();
    this.memory.audit(client, "order.add", { id, scope: input.scope, action: rule.action, state });
    return toOrder(this.sql.exec("SELECT * FROM orders WHERE id = ?", id).toArray()[0]!);
  }

  /** Activates or disables an order. Only for the person (the explorer), never for an agent. */
  setOrderState(client: Client, id: string, state: "active" | "disabled"): Order | null {
    this.memory.userId(client);
    this.requireOrders();
    const row = this.sql.exec("SELECT scope FROM orders WHERE id = ?", id).toArray()[0];
    if (!row) return null;
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    this.sql.exec("UPDATE orders SET state = ?, updated_at = ? WHERE id = ?", state, Date.now(), id);
    this.bumpOrders();
    this.memory.audit(client, `order.${state === "active" ? "activate" : "disable"}`, { id });
    return toOrder(this.sql.exec("SELECT * FROM orders WHERE id = ?", id).toArray()[0]!);
  }

  /** Deletes an order and its strikes. Only for the person (the explorer), never for an agent. */
  deleteOrder(client: Client, id: string): { deleted: number } {
    this.memory.userId(client);
    this.requireOrders();
    const row = this.sql.exec("SELECT scope FROM orders WHERE id = ?", id).toArray()[0];
    if (!row) return { deleted: 0 };
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM order_strikes WHERE order_id = ?", id);
      this.sql.exec("DELETE FROM orders WHERE id = ?", id);
    });
    this.bumpOrders();
    this.memory.audit(client, "order.delete", { id });
    return { deleted: 1 };
  }

  /**
   * Checks one tool call against the active orders in these scopes. A call an order
   * stops or flags is recorded as a strike: order, connector, tool name and session,
   * never the call's input. With `track`, an order of a project behind another wall still
   * holds, but the answer leaves out which one it is and what it says.
   */
  checkToolCall(client: Client, scopes: string[], call: ToolCall, session?: string, track?: Tracked): Decision | null {
    this.memory.userId(client);
    this.requireOrders();
    const readable = scopes.filter((s) => can(client, "read", s));
    if (!readable.length) return null;
    const orders = this.sql
      .exec("SELECT * FROM orders WHERE state = 'active' AND scope IN (SELECT value FROM json_each(?)) ORDER BY created_at, id", JSON.stringify(readable))
      .toArray()
      .map(toOrder);
    // Of two orders that are equally strict, the one that may be named answers.
    const open = this.orderScopes(client, readable, track).scopes;
    const decision = evaluate([...orders.filter((o) => open.includes(o.scope)), ...orders.filter((o) => !open.includes(o.scope))], call);
    if (decision) {
      const now = Date.now();
      this.sql.exec(
        "INSERT INTO order_strikes (order_id, at, client_id, tool, action, session) VALUES (?, ?, ?, ?, ?, ?)",
        decision.order, now, client.id, call.tool_name.slice(0, 200), decision.action, session?.slice(0, 200) ?? null,
      );
      // Strikes are kept for 90 days.
      this.sql.exec("DELETE FROM order_strikes WHERE at < ?", now - 90 * 86_400_000);
      const scope = orders.find((o) => o.id === decision.order)!.scope;
      if (!open.includes(scope)) return withheld(decision.action);
      // Under this conversation's own key only: one connector's hook may speak for several sessions at a time.
      const wall = wallOf(scope, this.memory.projectWalls.walls());
      if (track && wall !== null) {
        this.memory.projectWalls.markRead(this.memory.projectWalls.conversationKey(client, track), wall, scope, now);
        if (!track.conversation) this.memory.projectWalls.markRead(this.memory.projectWalls.unnamedKey(client), wall, scope, now);
      }
    }
    return decision;
  }

  /** The latest strikes, newest first, for the explorer. */
  listStrikes(client: Client, limit = 50) {
    this.memory.userId(client);
    this.requireOrders();
    return this.sql
      .exec("SELECT order_id, at, client_id, tool, action, session FROM order_strikes ORDER BY seq DESC LIMIT ?", Math.min(Math.max(Math.trunc(limit) || 50, 1), 200))
      .toArray()
      .map((r) => ({ order: String(r.order_id), at: iso(r.at), client: String(r.client_id), tool: String(r.tool), action: String(r.action), session: r.session === null ? null : String(r.session) }));
  }
}
