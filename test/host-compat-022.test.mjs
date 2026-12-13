import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import semver from 'semver';

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const peerLock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'))
  .packages[''].peerDependencies;
const hostedRc = '0.2.2-rc.1';
const supportedReleases = ['0.1.0-rc.6', '0.2.0-rc.1', '0.2.1-rc.5', '0.2.2-alpha.3', hostedRc, '0.2.2'];

test('declared DSH peer range and lock agree with latest 0.2.2-rc.1 prerelease dependencies', () => {
  for (const name of [
    '@deepseek-ai/dsh-credentials',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-sandbox-policy',
    '@deepseek-ai/dsh-scope',
  ]) {
    const range = manifest.peerDependencies[name];
    assert.equal(range, peerLock[name], `${name} package.json and package-lock.json differ`);
    for (const version of supportedReleases) {
      assert.equal(semver.satisfies(version, range), true, `${name}@${version} must be installable`);
    }
    assert.equal(semver.satisfies('0.1.0-rc.5', range), false, `${name} must keep its lower bound`);
    assert.equal(semver.satisfies('0.1.0-rc.10', range), true, `${name} should accept later 0.1.0 release candidates`);
    assert.equal(semver.satisfies('0.2.2', range), true, `${name} must accept 0.2.2`);
    // issue #166：用户裁决放宽上界到 0.2.3（方案 B）。原「must cap the stable line at
    // 0.2.2」保护被移除 —— 代价明确：日后 0.2.3 若有破坏性变更，不再有范围门禁拦截，
    // 只能靠 canary 与运行时能力探测暴露。下面的 0.3.0 断言仍守住下一个次版本边界。
    assert.equal(semver.satisfies('0.2.3-alpha.2', range), true, `${name} must accept 0.2.3 prereleases`);
    assert.equal(semver.satisfies('0.2.3-rc.1', range), true, `${name} must accept 0.2.3 release candidates`);
    assert.equal(semver.satisfies('0.2.3', range), true, `${name} must accept the 0.2.3 stable release`);
    // issue #222（2026-12，用户裁决 A）：把 0.3.0 这一 core 全系纳入声明式范围。
    // 0.2.4 stable 由 `<=0.3.0` 的裸上界顺带纳入（副作用，已记录）；0.2.4 预发布仍拒。
    assert.equal(semver.satisfies('0.2.4-alpha.1', range), false, `${name} must keep rejecting 0.2.4 prereleases`);
    assert.equal(semver.satisfies('0.2.4', range), true, `${name} now accepts 0.2.4 stable via the <=0.3.0 bound (documented side effect)`);
    assert.equal(semver.satisfies('0.3.0-0', range), true, `${name} must accept the 0.3.0 prerelease floor`);
    assert.equal(semver.satisfies('0.3.0-alpha.1', range), true, `${name} must accept 0.3.0 alphas`);
    assert.equal(semver.satisfies('0.3.0-rc.1', range), true, `${name} must accept 0.3.0 release candidates`);
    assert.equal(semver.satisfies('0.3.0', range), true, `${name} must accept the 0.3.0 stable release`);
    // 决定 A 的授权单位是 0.3.0 这一 core，不是 0.3.x：0.3.1 与 0.4.0 一律拒。
    assert.equal(semver.satisfies('0.3.1-0', range), false, `${name} must reject 0.3.1 prereleases`);
    assert.equal(semver.satisfies('0.3.1', range), false, `${name} must reject 0.3.1 stable`);
    assert.equal(semver.satisfies('0.4.0-rc.1', range), false, `${name} must reject 0.4.0 release candidates`);
    assert.equal(semver.satisfies('0.4.0', range), false, `${name} must reject 0.4.0 stable`);
  }
  assert.equal(semver.satisfies('3.19.0', manifest.peerDependencies['@deepseek-ai/schemastery']), true);
});

// issue #211（P1）：0.2.3-alpha.3 起宿主把 schemastery 提到 `~3.20.0-alpha.N`（预发布），
// 而 `>=3.18.1` 按 npm 默认语义**不接受任何 3.20.0 预发布**——npm 装包会 ERESOLVE，
// pnpm（本仓库文档化路径）只告警但仍是不满足。修法同 #20/#166：给 3.20.0 预发布加显式分支。
test('schemastery peer range accepts 3.20.0 prereleases while keeping the 3.18.1 lower bound', () => {
  const range = manifest.peerDependencies['@deepseek-ai/schemastery'];
  assert.equal(range, peerLock['@deepseek-ai/schemastery'], 'package.json and package-lock.json differ');
  // 旧宿主仍可装
  for (const version of ['3.18.1', '3.18.9', '3.19.0', '3.19.1']) {
    assert.equal(semver.satisfies(version, range), true, `schemastery@${version} must stay installable`);
  }
  // 0.2.3-alpha.3（~3.20.0-alpha.2）/ alpha.4（~3.20.0-alpha.3）以及后续 rc/stable
  for (const version of ['3.20.0-alpha.0', '3.20.0-alpha.2', '3.20.0-alpha.3', '3.20.0-rc.1', '3.20.0']) {
    assert.equal(semver.satisfies(version, range), true, `schemastery@${version} must be accepted`);
  }
  // 下界仍守住：3.17.x 不可声明为满足
  assert.equal(semver.satisfies('3.17.9', range), false, 'must keep the 3.18.1 lower bound');
});
