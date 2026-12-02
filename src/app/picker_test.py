# Self-contained check: any order can add any item, exclusive flavors included.
import json, asyncio, sys, uuid, copy, datetime
from playwright.async_api import async_playwright
SP = "/tmp/claude-0/-home-claude/afdc10b5-bbe0-56c2-96d3-b3cf3620324d/scratchpad"
html = open('/home/claude/creamery/app/site/index.html').read().replace('https://jnfksxaswtxpgsgfmpdm.supabase.co/functions/v1/inventory', 'https://fn.test/inventory')
open(f'{SP}/picker.html', 'w').write(html)
H = {"access-control-allow-origin": "*"}
NOW = "2026-12-02T14:00:00Z"
# three weeks of plain sales, one row per day per item
daily = []
for k in range(1, 30):
    d = (datetime.date(2026, 12, 2) - datetime.timedelta(days=k)).isoformat()
    for lst, mod, q in [("Ice Cream Base", "Vanilla", 40), ("Ice Cream Base", "Chocolate", 20), ("Ice Cream Base", "Moose Tracks", 6), ("Mix-In's", "Oreo's", 30), ("Mix-In's", "Brownie Bites", 15)]:
        daily.append({"ModifierSales.modifier_list_name": lst, "ModifierSales.modifier_name": mod, "ModifierSales.item_name": "Regular Ice Cream", "ModifierSales.reporting_day.day": d + "T00:00:00.000", "ModifierSales.net_quantity": q})
T0 = "2026-12-02T13:00:00.000Z"
settings = {"cap": 16, "floors": {"sunWed": 6, "thuSat": 10}, "yields": {"vanilla": 21, "chocolate": 25, "exclusive": 22}, "supplies": {"coverTo": 14, "topUpBelow": 10, "samsMinimum": 50},
            "gordon": {"fee": 10, "minimum": 75, "windows": [{"label": "10 AM to 2 PM", "cutoff": "09:30"}, {"label": "2 to 5 PM", "cutoff": "13:00"}]},
            "exclusives": [{"name": "Mint Chocolate Chip", "serving": True, "since": "2026-11-08T14:00:00.000Z"}, {"name": "Moose Tracks", "serving": True, "since": "2026-11-08T14:00:00.000Z"}], "team": [], "adjust": {}, "closedDates": []}
docs = [{"collection": "config", "id": "settings", "data": settings}]
for k, v in {"vanilla": 5, "chocolate": 3, "oreos": 2, "brownies": 60, "strawberries": 1, "spray": 3, "wipes": 2}.items():
    docs.append({"collection": "counts", "id": "c-" + k, "data": {"item": k, "value": v, "at": T0}})
docs.append({"collection": "counts", "id": "c-moose", "data": {"item": "exclusive", "name": "Moose Tracks", "value": 1, "at": T0}})
docs.append({"collection": "orders", "id": "o-g", "data": {"supplier": "gordon", "lines": {"vanilla": 4, "chocolate": 2}, "placedAt": T0, "arrivesOn": "2026-12-02", "window": "2 to 5 PM", "windowStart": "14:00", "status": "placed"}})
def merge(a, b):
    out = dict(a)
    for k, v in b.items(): out[k] = merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out
class Srv:
    def __init__(self, docs): self.docs = copy.deepcopy(docs)
    def get(self, col, i): return next((d for d in self.docs if d["collection"] == col and d["id"] == i), None)
    def of(self, col): return [d for d in self.docs if d["collection"] == col]
    async def handle(self, route):
        req = route.request
        if req.method == "OPTIONS": return await route.fulfill(status=200, headers={**H, "access-control-allow-headers": "*"})
        b = json.loads(req.post_data or "{}"); op = b.get("op")
        if op == "state": return await route.fulfill(json={"docs": copy.deepcopy(self.docs)}, headers=H)
        if op == "sales": return await route.fulfill(json={"data": daily if b["query"]["timeDimensions"][0]["dimension"].endswith("reporting_day") else []}, headers=H)
        if op == "add":
            i = str(uuid.uuid4()); self.docs.append({"collection": b["collection"], "id": i, "data": b["data"]}); return await route.fulfill(json={"id": i}, headers=H)
        if op == "set":
            d = self.get(b["collection"], b["id"]); d["data"] = b["data"]; return await route.fulfill(json={"id": b["id"]}, headers=H)
        if op == "update":
            d = self.get(b["collection"], b["id"]); d["data"] = merge(d["data"], b["data"])
            for k in b.get("replace") or []:
                if k in b["data"]: d["data"][k] = b["data"][k]
            return await route.fulfill(json={"id": b["id"]}, headers=H)
        return await route.fulfill(status=400, json={"error": "bad_request"}, headers=H)
res = []
def check(name, ok, info=""):
    res.append(bool(ok)); print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  ({info})"))
async def main():
    async with async_playwright() as p:
        br = await p.chromium.launch()
        for vp in [(390, 844), (1366, 900)]:
            srv = Srv(docs); ctx = await br.new_context(viewport={"width": vp[0], "height": vp[1]})
            await ctx.add_init_script("localStorage.setItem('cc-inventory-passcode','1234')"); await ctx.route("https://fn.test/**", srv.handle)
            pg = await ctx.new_page(); errs = []; pg.on("pageerror", lambda e: errs.append(str(e)))
            await pg.clock.set_fixed_time(NOW); await pg.goto(f'file://{SP}/picker.html'); await pg.wait_for_timeout(1500)
            tag = "phone" if vp[0] < 900 else "laptop"
            await pg.click('#today [data-act=edit-order][data-id="o-g"]'); await pg.wait_for_timeout(200)
            opts = await pg.eval_on_selector_all("#addLine option", "els => els.map(e => e.value)")
            groups = await pg.eval_on_selector_all("#addLine optgroup", "els => els.map(e => e.label)")
            check(f"{tag}: Gordon's picker offers far more than bananas", len(opts) > 20 and "bananas" in opts and "oreos" in opts and "spray" in opts, str(opts))
            check(f"{tag}: Gordon's picker lists both exclusive flavors", "ex:Mint Chocolate Chip" in opts and "ex:Moose Tracks" in opts, str(opts))
            check(f"{tag}: picker is grouped and skips what's already on the order", groups[0] == "Ice cream" and "vanilla" not in opts and "chocolate" not in opts, str(groups))
            await pg.select_option("#addLine", "ex:Moose Tracks"); await pg.wait_for_timeout(150)
            await pg.click('.sheet [data-step="1"][data-id="o-ex:Moose Tracks"]')
            await pg.select_option("#addLine", "bananas"); await pg.wait_for_timeout(150)
            check(f"{tag}: added rows show and step", await pg.inner_text('[id="v-o-ex:Moose Tracks"]') == "2" and await pg.inner_text("#v-o-bananas") == "1")
            await pg.click("[data-act=save-order]"); await pg.wait_for_timeout(900)
            o = srv.get("orders", "o-g")["data"]
            check(f"{tag}: saved with the added items", o["lines"] == {"vanilla": 4, "chocolate": 2, "ex:Moose Tracks": 2, "bananas": 1}, str(o["lines"]))
            card = await pg.inner_text("#today")
            check(f"{tag}: order card shows Moose Tracks", "Moose Tracks" in card and "Bananas" in card, card[:300])
            await pg.click('#today [data-act=arrived][data-id="o-g"]'); await pg.wait_for_timeout(200)
            check(f"{tag}: arrival sheet lists the flavor", "Moose Tracks" in await pg.inner_text(".sheet"))
            await pg.click("[data-act=save-arrive]"); await pg.wait_for_timeout(1000)
            dl = [d["data"] for d in srv.of("deliveries")]
            mt = [d for d in dl if d["item"] == "exclusive"]
            check(f"{tag}: arrival adds Moose Tracks tubs by name", len(mt) == 1 and mt[0]["name"] == "Moose Tracks" and mt[0]["qty"] == 2, str(dl))
            await pg.click(".bar-bottom [data-tab=stock]" if tag == "phone" else ".tabs-top [data-tab=stock]"); await pg.wait_for_timeout(200)
            ex = await pg.inner_text("#exclusive")
            check(f"{tag}: Moose Tracks now 3 tubs", "Moose Tracks\n3" in ex or "3\ntubs" in ex.split("Moose Tracks")[1][:30], ex[:300])
            # Sam's: log an order from scratch, ice cream not offered
            await pg.click(".bar-bottom [data-tab=today]" if tag == "phone" else ".tabs-top [data-tab=today]"); await pg.wait_for_timeout(150)
            await pg.click("#today [data-act=log-sams]"); await pg.wait_for_timeout(200)
            sopts = await pg.eval_on_selector_all("#addLine option", "els => els.map(e => e.value)")
            check(f"{tag}: Sam's picker has everything but ice cream", "oreos" in sopts and "chips" in sopts and "bananas" in sopts and "vanilla" not in sopts and not any(x.startswith("ex:") for x in sopts), str(sopts))
            await pg.click(".sheet footer [data-act=close]")
            check(f"{tag}: no page errors", not errs, str(errs))
            await ctx.close()
        await br.close()
    print(f"\n{sum(res)}/{len(res)} passed"); sys.exit(0 if all(res) else 1)
asyncio.run(main())
