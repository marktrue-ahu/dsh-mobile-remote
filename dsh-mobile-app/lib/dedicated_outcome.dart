// 专用安全写入（模型/Agent 默认/权限默认/官方卡片）的“结果未知”统一分类。
//
// 仅在提交（mutating）阶段使用：宿主可能已应用写入但响应丢失/畸形，或网络中断，
// 必须按未知结果冻结、回读、不得自动重试。503 capability/audit 等已知失败返回 false。
import 'dart:async';
import 'dart:io';

import 'package:http/http.dart' show ClientException;

import 'api.dart';

bool dedicatedUnknownOutcome(Object error, {required bool mutating}) {
  if (!mutating) return false;
  if (error is ApiException) {
    if (error.code == 'outcome-unknown' || error.body?['result'] == 'unknown') {
      return true;
    }
    // mutate 已发出：500/502/504 与 HTTP 200 畸形/非对象体均不能证明未写入 → 按未知处理；
    // 503 capability-unavailable/audit-unavailable（无 result=unknown/applied）保留已知失败语义。
    return error.status == 500 ||
        error.status == 502 ||
        error.status == 504 ||
        error.status == 200;
  }
  // 提交已发出后网络中断/超时：结果未知，不能当失败重试。
  return error is SocketException ||
      error is TimeoutException ||
      error is HttpException ||
      error is ClientException;
}
