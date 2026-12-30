"""进阶冲突同步测试：迟到旧数据防覆盖、已解决移回主库收敛、疑问清空与新增不误删、刷新持久化。"""
import os
import subprocess
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PORT = int(os.environ.get("E2E_CONFLICT_PORT", "8797"))
BASE = f"http://127.0.0.1:{PORT}"


def run():
    srv = subprocess.Popen(
        ["node", str(ROOT / "test" / "dev-server.mjs"), "--port", str(PORT)],
        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True
    )
    time.sleep(1.2)
    if srv.poll() is not None:
        raise RuntimeError(f"测试服务器启动失败: {srv.stderr.read()}")
    errs = []
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(headless=True)
            ctxa = b.new_context()
            pa = ctxa.new_page()
            pa.on("pageerror", lambda e: errs.append("A: " + str(e)))
            pa.goto(BASE + "/")
            pa.wait_for_function("JSON.parse(localStorage.getItem('cet6-vocab-sync-v2') || '{}').initialized === true", timeout=10000)
            pa.evaluate("""() => {
              const cs = []; state.domains.forEach(d => d.subs.forEach(s => s.cards.forEach(c => cs.push(c))));
              window.__mTerms = [cs[30].term, cs[31].term];
              cs[30].level = 0; cs[30].updatedAt = Date.now();
              cs[31].level = 0; cs[31].updatedAt = Date.now(); save();
              refreshKnowledgeBase(); closeModal();
              document.getElementById('qInput').value = '旧疑问A'; saveQuestion();
            }""")
            pa.evaluate("doSync(true)")
            space = pa.evaluate("JSON.parse(localStorage.getItem('cet6-vocab-sync-v2')).space")

            ctxb = b.new_context()
            pb = ctxb.new_page()
            pb.on("pageerror", lambda e: errs.append("B: " + str(e)))
            pb.goto(f"{BASE}/#s={space}", wait_until="domcontentloaded")
            pb.wait_for_function("JSON.parse(localStorage.getItem('cet6-vocab-sync-v2') || '{}').initialized === true", timeout=10000)
            time.sleep(1.5)
            assert pb.evaluate("state.mastered.length") == 2

            # C1 迟到旧时间戳不覆盖新等级
            non_m = pb.evaluate("""() => { const c = state.domains[0].subs[0].cards[0]; setLevel(c.id, 5); doSync(true); return c.term; }""")
            time.sleep(0.5)
            pb.evaluate("""(term) => fetch('/api/sync', {
              method: 'POST', headers: {'Content-Type': 'application/json', 'X-Space': JSON.parse(localStorage.getItem('cet6-vocab-sync-v2')).space},
              body: JSON.stringify({ cards: [{ d: '高频词汇', s: 'A', card: { term, level: 1, note: '', updatedAt: Date.now() - 20000 } }] })
            })""", non_m)
            pb.evaluate("doSync(true)")
            lv = pb.evaluate("(term) => allCards().find(c => c.term === term).level", non_m)
            assert lv == 5, f"旧数据不应覆盖 L5，实际为 {lv}"
            print("[PASS] C1 迟到旧时间戳不会覆盖新等级（保持 L5）", flush=True)

            # C2 移回主库跨设备收敛
            pb.evaluate("""() => {
              const list = state.mastered.slice();
              list.forEach(m => {
                const { s } = ensurePath(m.domainName, m.subName);
                s.cards.push({ id: 'back_' + Date.now() + '_' + m.term, term: m.term, note: m.note || '', level: 1, updatedAt: Date.now(), due: 0, interval: 0, ease: 2.5, reps: 0, lapses: 0, lastReview: 0 });
              });
              state.mastered = [];
              save();
            }""")
            pb.evaluate("doSync(true)")
            time.sleep(0.3)
            pa.evaluate("doSync(true)")
            m_len_a = pa.evaluate("state.mastered.length")
            in_main_count = pa.evaluate("""() => {
              return window.__mTerms.filter(t => {
                let hit = null;
                state.domains.forEach(d => d.subs.forEach(s => s.cards.forEach(c => { if (c.term === t) hit = c; })));
                return hit && hit.level === 1;
              }).length;
            }""")
            assert m_len_a == 0 and in_main_count == 2, f"移回主库未收敛: mastered={m_len_a}, inMainL1={in_main_count}"
            print("[PASS] C2 B 移回主库 -> A 自动从已解决库移出并放回主库 L1", flush=True)

            # C3 疑问清空与后续新增不误删
            clear_info = pb.evaluate("""async () => {
              state.questions = []; save();
              const ok = await doSync(true);
              return { ok, status: syncStatusText, bQ: state.questions.length, lastQClear: readSyncSnap().lastQClear };
            }""")
            print("B clear info:", clear_info, flush=True)
            a_sync_info = pa.evaluate("""async () => {
              const ok = await doSync(true);
              return { ok, status: syncStatusText, aQ: state.questions.length, lastQClear: readSyncSnap().lastQClear };
            }""")
            print("A sync info:", a_sync_info, flush=True)
            assert pa.evaluate("state.questions.length") == 0, "A 的疑问应被同步清空"

            pb.evaluate("document.getElementById('qInput').value = '清空后新疑问'; saveQuestion();")
            pb.evaluate("doSync(true)")
            time.sleep(0.2)
            pa.evaluate("doSync(true)")
            qs = pa.evaluate("state.questions.map(q => q.text)")
            assert qs == ['清空后新疑问'], f"疑问集合不符: {qs}"
            print("[PASS] C3 清空疑问跨设备生效，清空后新增疑问不误删、旧疑问不复活", flush=True)

            # C4 刷新重开页面持久化
            pa.reload(wait_until="domcontentloaded")
            pa.wait_for_function("JSON.parse(localStorage.getItem('cet6-vocab-sync-v2') || '{}').initialized === true", timeout=10000)
            time.sleep(1)
            assert pa.evaluate("state.mastered.length") == 0
            assert pa.evaluate("state.questions.length") == 1
            lv_after = pa.evaluate("(term) => allCards().find(c => c.term === term).level", non_m)
            assert lv_after == 5
            print("[PASS] C4 刷新重开页面后进度完整保留", flush=True)
            b.close()
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=5)
        except Exception:
            srv.kill()
    assert not errs, f"pageerrors: {errs}"
    print("ALL CONFLICT TESTS PASSED (0 pageerror)", flush=True)


if __name__ == "__main__":
    run()
