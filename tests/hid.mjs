/**
 * tests/hid.mjs — 虚拟 HID 键鼠（HIDMaestro）验收
 *
 * 为什么要有这个文件：这套能力此前全是手工验的（init → 设备管理器 → 打字 → 点击 → 滚轮），
 * 每次改动都得手工重来一遍，而且**假成功**踩过一次（init 报 ready 但设备管理器里没有设备）。
 * 这里把关键判据固化成断言，回归时一把跑完。
 *
 * 前置：本机已装 HIDMaestro 驱动（driver/README.md），管理员权限（装驱动/建设备需要）。
 * 副作用：会创建并销毁虚拟键鼠；结束时会 dispose，跑完设备管理器里不应残留 HM_ 设备。
 *
 * 判据：
 *   1 init 后 hid_verify 数到的设备数 > 0（挡住"报成功但设备不存在"的假成功）
 *   2 键盘：VK → HID usage 映射正确（A=0x04, Z=0x1D, ENTER=0x28, CTRL=0xE0）
 *   3 鼠标：相对移动真的改变光标位置（方向正确即可，数值受系统指针加速影响）
 *   4 滚轮：超范围参数不报错（内部按 ≤120 分批），且不把光标乱移
 *   5 dispose 后 ready=false
 */
import { call as helperCall } from '../permission-plugin/lib/exam/core/input/helper.mjs';

const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

// 1) init + 设备核对
const init = await helperCall('hid_init', {}, 240000).catch((e) => ({ ok: false, error: String(e.message || e) }));
say({ step: 'init', ok: init.ok, ready: init.ready, kb: init.keyboard, mouse: init.mouse, error: init.error });
chk('hid_init 成功', init.ok === true && init.ready === true, init.error || '');

const v1 = await helperCall('hid_verify', {}, 20000).catch((e) => ({ error: String(e.message || e) }));
say({ step: 'verify', count: v1.count, names: v1.names });
chk('设备管理器里真的有设备（挡住假成功）', typeof v1.count === 'number' && v1.count > 0, 'count=' + v1.count);

// 2) 键盘 usage 映射
const cases = [['A', '0x04'], ['Z', '0x1D'], ['ENTER', '0x28'], ['CTRL', '0xE0'], ['F5', '0x3E']];
for (const [name, expect] of cases) {
  const r = await helperCall('hid_key', { keys: [name], holdMs: 20 }, 20000).catch((e) => ({ done: false, error: String(e.message || e) }));
  const got = r && r.usages && r.usages[0];
  say({ step: 'key', name, got });
  chk(`键 ${name} 映射为 ${expect}`, got === expect, 'got=' + got);
}

// 3) 鼠标相对移动
const p0 = await helperCall('cursor_get', {}, 10000).catch(() => null);
const m1 = await helperCall('hid_mouse', { dx: 40, dy: 20 }, 15000).catch((e) => ({ done: false, error: String(e.message || e) }));
await new Promise((r) => setTimeout(r, 400));
const p1 = await helperCall('cursor_get', {}, 10000).catch(() => null);
say({ step: 'mouse', ok: m1.done, from: p0, to: p1 });
chk('鼠标相对移动命令成功', m1.done === true, m1.error || '');
chk('光标方向正确（x/y 都增大）', !!p0 && !!p1 && p1.x > p0.x && p1.y > p0.y, `(${p0 && p0.x},${p0 && p0.y})→(${p1 && p1.x},${p1 && p1.y})`);

// 4) 滚轮超范围：不报错，且位移只应用一次
const beforeWheel = await helperCall('cursor_get', {}, 10000).catch(() => null);
const w1 = await helperCall('hid_mouse', { dx: 0, dy: 0, wheel: -600 }, 25000).catch((e) => ({ done: false, error: String(e.message || e) }));
await new Promise((r) => setTimeout(r, 400));
const afterWheel = await helperCall('cursor_get', {}, 10000).catch(() => null);
say({ step: 'wheel', ok: w1.done, wheel: w1.wheel, from: beforeWheel, to: afterWheel });
chk('滚轮超范围不报错（内部按 ≤120 分批）', w1.done === true, w1.error || '');
chk('滚轮不移动光标', !!beforeWheel && !!afterWheel && beforeWheel.x === afterWheel.x && beforeWheel.y === afterWheel.y,
  `(${beforeWheel && beforeWheel.x},${beforeWheel && beforeWheel.y})→(${afterWheel && afterWheel.x},${afterWheel && afterWheel.y})`);

// 5) dispose
const dis = await helperCall('hid_dispose', {}, 15000).catch((e) => ({ error: String(e.message || e) }));
const st = await helperCall('hid_status', {}, 10000).catch(() => ({}));
say({ step: 'dispose', done: dis.done, readyAfter: st.ready });
chk('dispose 后 ready=false', st.ready === false, 'ready=' + st.ready);

await new Promise((r) => setTimeout(r, 1500));
const v2 = await helperCall('hid_verify', {}, 20000).catch(() => ({}));
say({ step: 'devices-after-dispose', count: v2.count });
chk('dispose 后设备节点应清空', v2.count === 0, 'count=' + v2.count + '（若不为 0，用 HIDMaestroTest cleanup 清残留）');

console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
