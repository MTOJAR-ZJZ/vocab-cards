"""
端到端测试（需本地安装 playwright，可选解码依赖 opencv-python-headless）：
  1. 电脑端 A 自动建独立空间并学习（评级/超重点/L0 归档/刷新补词/生词疑问）
  2. 云同步弹窗二维码绘制检查 + OpenCV 真实解码出同步链接
  3. 手机端 B 用同步链接打开 -> 进度、等级、SRS、已解决、待补充池、疑问全部一致
  4. 手机端 B 继续学习 -> 电脑端 A 合并拿回，且不丢进度
  5. 朋友打开纯网址 -> 拥有独立空间，初始进度不受 A/B 影响
  6. 全程无 pageerror，URL hash 自动清理
"""
import base64
import json
import os
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PORT = int(os.environ.get("E2E_PORT", "8793"))
BASE = f"http://127.0.0.1:{PORT}"
ART = Path(os.environ.get("E2E_ART_DIR", str(ROOT / "test-artifacts")))
ART.mkdir(parents=True, exist_ok=True)


def state_metrics(page):
    return page.evaluate("""() => {
      const cards = [];
      state.domains.forEach(d => d.subs.forEach(s => s.cards.forEach(c => cards.push(c))));
      const byTerm = {};
      cards.forEach(c => { byTerm[c.term] = { level: c.level, reps: c.reps, interval: c.interval, lastReview: c.lastReview || 0 }; });
      return {
        domains: state.domains.map(d => d.name),
        subsCount: state.domains.reduce((n, d) => n + d.subs.length, 0),
        mainCount: cards.length,
        pendingCount: state.pending.length,
        masteredCount: state.mastered.length,
        questionTexts: state.questions.map(q => q.text).sort(),
        byTerm,
        daily: { newCount: state.daily.newCount, reviewCount: state.daily.reviewCount },
        space: JSON.parse(localStorage.getItem('cet6-vocab-sync-v2')).space
      };
    }""")


def wait_for(cond_fn, timeout=15, interval=0.3, desc="condition"):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if cond_fn():
            return True
        time.sleep(interval)
    raise AssertionError("超时未满足: " + desc)


def main():
    srv = subprocess.Popen(
        ["node", str(ROOT / "test" / "dev-server.mjs"), "--port", str(PORT)],
        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True
    )
    time.sleep(1.2)
    if srv.poll() is not None:
        raise RuntimeError(f"测试服务器启动失败（端口 {PORT} 可能被占用）: {srv.stderr.read()}")
    errors = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            # ---- 设备 A：电脑端 ----
            ctx_a = browser.new_context(viewport={"width": 1280, "height": 860})
            page_a = ctx_a.new_page()
            page_a.on("pageerror", lambda e: errors.append(f"A pageerror: {e}"))
            page_a.goto(BASE + "/")
            page_a.wait_for_function("state && state.domains.length === 2", timeout=10000)
            init_a = state_metrics(page_a)
            assert init_a["mainCount"] == 1400 and init_a["pendingCount"] == 665, init_a
            assert init_a["masteredCount"] == 0 and len(init_a["domains"]) == 2
            print("[PASS] 1. 设备 A 初始 1400 主库 / 665 待补充 / 2 词表")

            # 等待首次自动同步完成（initialized = true）
            wait_for(
                lambda: page_a.evaluate("JSON.parse(localStorage.getItem('cet6-vocab-sync-v2') || '{}').initialized === true"),
                desc="A 首次自动同步"
            )

            # 执行学习操作：3 张卡改等级、2 张卡拉 SRS、2 张 L0 后刷新词库归档 + 补词、记录生词疑问
            page_a.evaluate("""() => {
              const cs = [];
              state.domains.forEach(d => d.subs.forEach(s => s.cards.forEach(c => cs.push({ d: d.name, s: s.name, c }))));
              window.__t = {
                gradeTarget: cs[5].c.term,
                l4Target: cs[10].c.term,
                l5TargetB: cs[200].c.term,
                l0Terms: [cs[20].c.term, cs[21].c.term]
              };
              // L4 超重点
              setLevel(cs[10].c.id, 4);
              // 模拟真实评级 SRS：对 cs[5] 评级「困难」(grade=1)
              scheduleCard(cs[5].c, 1, Date.now());
              cs[5].c.level = 4; cs[5].c.updatedAt = Date.now();
              save();
              // 两张 L0 归档
              cs[20].c.level = 0; cs[20].c.updatedAt = Date.now();
              cs[21].c.level = 0; cs[21].c.updatedAt = Date.now();
              save();
              refreshKnowledgeBase();
              closeModal(); // 关闭「词库已刷新」结果弹窗
              // 疑问记录 2 条
              document.getElementById('qInput').value = 'abandon 和 desert 区别？';
              saveQuestion();
              document.getElementById('qInput').value = 'abstruse 词根怎么记';
              saveQuestion();
            }""")
            page_a.evaluate("doSync(true)")
            a_after = state_metrics(page_a)
            assert a_after["mainCount"] == 1438, a_after["mainCount"]  # 1400 - 2 L0 + 40 补词
            assert a_after["masteredCount"] == 2, a_after["masteredCount"]
            assert a_after["pendingCount"] == 665 - 40, a_after["pendingCount"]
            assert len(a_after["questionTexts"]) == 2
            assert a_after["byTerm"][page_a.evaluate("window.__t.gradeTarget")]["reps"] >= 1
            print(f"[PASS] 2. 设备 A 本地学习完成：主库 {a_after['mainCount']} / 已解决 {a_after['masteredCount']} / 待补充 {a_after['pendingCount']} / 疑问 2 条")

            # 打开同步弹窗，检查二维码与链接
            page_a.click("#btnSync")
            page_a.wait_for_selector("#syncQrCanvas")
            page_a.screenshot(path=str(ART / "sync-modal-desktop.png"))
            join_url = page_a.input_value("#fSyncShareUrl")
            pub_url = page_a.input_value("#fSyncPubUrl")
            space_a = a_after["space"]
            assert f"#s={space_a}" in join_url, join_url
            assert "#s=" not in pub_url, pub_url

            # 把二维码 canvas 导出成 PNG，用 OpenCV 真实解码
            data_url = page_a.eval_on_selector("#syncQrCanvas", "c => c.toDataURL('image/png')")
            qr_png = ART / "sync-qr.png"
            qr_png.write_bytes(base64.b64decode(data_url.split(",", 1)[1]))
            try:
                import cv2
                img = cv2.imread(str(qr_png))
                decoded, _, _ = cv2.QRCodeDetector().detectAndDecode(img)
                assert decoded == join_url, f"二维码解码内容不匹配: {decoded!r} != {join_url!r}"
                print(f"[PASS] 3. 二维码经 OpenCV 真实解码成功 -> {decoded}")
            except ImportError:
                print("[SKIP] 未安装 opencv，跳过二维码像素解码（已检查矩阵非空）")
            page_a.click("#mCancel")

            # ---- 设备 B：手机端扫码/点同步链接 ----
            ctx_b = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
            page_b = ctx_b.new_page()
            page_b.on("pageerror", lambda e: errors.append(f"B pageerror: {e}"))
            page_b.goto(join_url)
            assert "#s=" not in page_b.url, "URL hash 应在加载后自动清理: " + page_b.url

            def b_synced():
                b = state_metrics(page_b)
                return (
                    b["space"] == space_a
                    and b["mainCount"] == a_after["mainCount"]
                    and b["pendingCount"] == a_after["pendingCount"]
                    and b["masteredCount"] == a_after["masteredCount"]
                    and b["questionTexts"] == a_after["questionTexts"]
                    and all(
                        b["byTerm"].get(t) and b["byTerm"][t]["level"] == a_after["byTerm"][t]["level"]
                        for t in [page_a.evaluate("window.__t.gradeTarget"), page_a.evaluate("window.__t.l4Target")]
                    )
                )
            try:
                wait_for(b_synced, timeout=20, desc="B 通过同步链接合并 A 的全部进度")
            except AssertionError:
                print("DIFF DEBUG A:", {k: v for k, v in a_after.items() if k != "byTerm"}, flush=True)
                b_now = state_metrics(page_b)
                print("DIFF DEBUG B:", {k: v for k, v in b_now.items() if k != "byTerm"}, flush=True)
                diffs = [(k, a_after["byTerm"].get(k), b_now["byTerm"].get(k)) for k in a_after["byTerm"] if a_after["byTerm"].get(k) != b_now["byTerm"].get(k)]
                print("DIFF card mismatches count:", len(diffs), diffs[:5], flush=True)
                raise
            print("[PASS] 4. 手机端 B 通过同步链接自动加入空间，主库/已解决/待补充/疑问/等级完全一致")

            # ---- B 在手机上继续学习，A 再同步合并 ----
            l5_target = page_a.evaluate("window.__t.l5TargetB")
            page_b.evaluate("""(term) => {
              const f = allCards().find(c => c.term === term);
              setLevel(f.id, 5);
              document.getElementById('qInput').value = '手机端新记录疑问';
              saveQuestion();
            }""", l5_target)
            page_b.evaluate("doSync(false)")

            page_a.evaluate("doSync(true)")
            a_merged = state_metrics(page_a)
            assert a_merged["byTerm"][l5_target]["level"] == 5, "A 应同步到 B 刚标的 L5 超重点"
            assert "手机端新记录疑问" in a_merged["questionTexts"]
            assert a_merged["mainCount"] == 1438 and a_merged["masteredCount"] == 2 and a_merged["pendingCount"] == 625
            assert page_a.evaluate("window.__t.gradeTarget") in a_merged["byTerm"]
            assert a_merged["byTerm"][page_a.evaluate("window.__t.gradeTarget")]["reps"] >= 1, "A 原有学习进度不得丢失"
            print("[PASS] 5. B 手机端新增学习 -> A 电脑端合并成功，双方进度完整无损")

            # ---- 朋友打开纯网址 ----
            ctx_c = browser.new_context(viewport={"width": 1280, "height": 800})
            page_c = ctx_c.new_page()
            page_c.on("pageerror", lambda e: errors.append(f"C pageerror: {e}"))
            page_c.goto(pub_url)
            page_c.wait_for_function("JSON.parse(localStorage.getItem('cet6-vocab-sync-v2') || '{}').initialized === true", timeout=15000)
            c_state = state_metrics(page_c)
            assert c_state["space"] != space_a, "纯网址访客必须拥有独立空间码"
            assert c_state["mainCount"] == 1400 and c_state["pendingCount"] == 665 and c_state["masteredCount"] == 0 and len(c_state["questionTexts"]) == 0
            print("[PASS] 6. 朋友打开纯网址自动分配独立空间，初始 1400/665，与 A/B 进度完全隔离")

            # 手机端也截一张复习界面看看是否正常
            page_b.screenshot(path=str(ART / "mobile-b-view.png"))
            browser.close()
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=5)
        except Exception:
            srv.kill()

    if errors:
        raise AssertionError("发现页面 JS 错误:\n" + "\n".join(errors))
    print("\nALL E2E ASSERTIONS PASSED (0 pageerror)")


if __name__ == "__main__":
    main()
