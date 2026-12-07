// GitLab #207：通知队列必须复核连接 epoch——同 host 重连后旧完成事件不得弹幽灵通知。
//
// 收帧层（store.connect 的 current()）只在**收帧那一刻**过滤旧连接；事件进入异步
// 队列后可能要等初始化/前项任务/availability 才执行，期间同 profile、同 host 重连
// 会让 api.connectionEpoch 递增而 ProfileNamespace.scope 不变。本文件覆盖：
//   1. 生产判据 attentionEventStillCurrent（scope + profileId/hostId/epoch）；
//   2. 队列层 AttentionWriteQueue 的连接代复核（执行前 + await 后保存前）。
import 'dart:async';

import 'package:dsh_mobile_app/attention.dart';
import 'package:dsh_mobile_app/attention_write_queue.dart';
import 'package:flutter_test/flutter_test.dart';

AttentionEvent _completed({
  String profileId = 'profile-1',
  String hostId = 'host-1',
  int epoch = 3,
}) => AttentionEvent(
  kind: AttentionKind.completed,
  sessionId: 'session-a',
  identity: terminalAttentionIdentity,
  at: DateTime(2026, 12, 7, 10),
  profileId: profileId,
  hostId: hostId,
  epoch: epoch,
);

AttentionSource _source({
  String profileId = 'profile-1',
  String hostId = 'host-1',
  int epoch = 3,
}) => AttentionSource(profileId: profileId, hostId: hostId, epoch: epoch);

void main() {
  group('attentionEventStillCurrent（#207 队列复核判据）', () {
    const scope = 'profile-1:host-1';

    test('scope 与三元组都未变 → 仍是当前连接', () {
      expect(
        attentionEventStillCurrent(
          event: _completed(),
          scope: scope,
          currentScope: scope,
          currentSource: _source(),
        ),
        isTrue,
      );
    });

    test('同 profile/host、epoch 递增（重连）→ 旧连接，必须丢弃', () {
      expect(
        attentionEventStillCurrent(
          event: _completed(epoch: 3),
          scope: scope,
          currentScope: scope,
          currentSource: _source(epoch: 4),
        ),
        isFalse,
        reason: 'scope 不变时仍要按 epoch 识别旧连接代的完成帧',
      );
    });

    test('换 host / 换 profile / 换 scope → 丢弃', () {
      final event = _completed();
      expect(
        attentionEventStillCurrent(
          event: event,
          scope: scope,
          currentScope: scope,
          currentSource: _source(hostId: 'host-2'),
        ),
        isFalse,
      );
      expect(
        attentionEventStillCurrent(
          event: event,
          scope: scope,
          currentScope: scope,
          currentSource: _source(profileId: 'profile-2'),
        ),
        isFalse,
      );
      expect(
        attentionEventStillCurrent(
          event: event,
          scope: scope,
          currentScope: 'profile-2:host-1',
          currentSource: _source(),
        ),
        isFalse,
      );
    });
  });

  group('旧连接代占位回收（#207）', () {
    test('丢弃旧连接事件时回收占位 → 同 key 的新连接事件仍可提醒', () {
      final ledger = AttentionLedger();
      final stale = _completed(epoch: 3);
      expect(ledger.reserve(stale), isTrue);
      // _handleAttention 在旧连接代丢弃前会 forget 本次占位（不得留在账本里）。
      ledger.forget(stale.key);
      expect(ledger.byKey(stale.key), isNull);
      expect(
        ledger.reserve(_completed(epoch: 4)),
        isTrue,
        reason: '旧代占位若残留，新连接上同 key 的完成事件会被当成近期已提醒而漏报',
      );
    });
  });

  group('AttentionWriteQueue 连接代复核（#207）', () {
    const scope = 'profile-1:host-1';

    test('队列暂停 + 同 host 重连 epoch 递增 → 旧完成事件不执行（不产生通知）', () async {
      var currentScope = scope;
      var currentSource = _source(epoch: 3);
      const capturedScope = scope;
      final capturedSource = _source(epoch: 3);
      final notifications = <String>[];
      final saves = <String>[];
      final queue = AttentionWriteQueue();
      final gate = Completer<void>();

      // 前项任务占住队列（模拟 _attentionReady / 上一条事件未完成）
      final blocker = queue.enqueue(
        scope: capturedScope,
        currentScope: () => currentScope,
        action: () => gate.future,
        save: (_) async {},
      );
      // 旧连接上入队的完成事件（action = 通知展示链路入口）
      final oldEvent = queue.enqueue(
        scope: capturedScope,
        currentScope: () => currentScope,
        isCurrent: () => capturedSource.matches(currentSource),
        action: () async => notifications.add('session-a:completed'),
        save: (savedScope) async => saves.add(savedScope),
      );
      await Future<void>.delayed(Duration.zero);
      expect(notifications, isEmpty, reason: '队列被前项占住，旧事件尚未执行');

      // 同 host 重连：epoch 3 → 4，scope 不变
      currentSource = _source(epoch: 4);
      gate.complete();
      await blocker;
      await oldEvent;

      expect(notifications, isEmpty, reason: '旧连接代的完成帧不得产生通知');
      expect(saves, isEmpty, reason: '旧任务不得把结果写进新连接的通知账本');
    });

    test('epoch 未变 → 完成事件正常执行并落账本（对照）', () async {
      var currentScope = scope;
      final currentSource = _source(epoch: 3);
      const capturedScope = scope;
      final capturedSource = _source(epoch: 3);
      final notifications = <String>[];
      final saves = <String>[];
      final queue = AttentionWriteQueue();

      await queue.enqueue(
        scope: capturedScope,
        currentScope: () => currentScope,
        isCurrent: () => capturedSource.matches(currentSource),
        action: () async => notifications.add('session-a:completed'),
        save: (savedScope) async => saves.add(savedScope),
      );

      expect(notifications, ['session-a:completed']);
      expect(saves, [scope]);
    });

    test('action 执行期间 epoch 递增 → 结果不再落账本（await 之后复核）', () async {
      final currentScope = scope;
      var currentSource = _source(epoch: 3);
      const capturedScope = scope;
      final capturedSource = _source(epoch: 3);
      final saves = <String>[];
      final queue = AttentionWriteQueue();
      final gate = Completer<void>();

      final task = queue.enqueue(
        scope: capturedScope,
        currentScope: () => currentScope,
        isCurrent: () => capturedSource.matches(currentSource),
        action: () => gate.future,
        save: (savedScope) async => saves.add(savedScope),
      );
      await Future<void>.delayed(Duration.zero);

      // 模拟 action 内关键 await 期间重连。
      currentSource = _source(epoch: 4);
      gate.complete();
      await task;

      expect(saves, isEmpty, reason: 'await 期间换了连接代，结果不得写入账本');
    });
  });
}
