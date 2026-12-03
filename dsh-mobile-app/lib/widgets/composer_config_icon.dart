// GitLab #189：输入栏「模型」「权限」两个图标入口。
//
// 规格（设计稿 v2 / SPEC-189 §1.1）：
// - 视觉 32×32、radius 9、底 line、图形 19dp、2dp 描边、ink2；
// - 命中区各 44×44 且相邻不重叠（由外层 Row 排布保证）；
// - 按下底变 #2B333D、图形 92% 缩放，120ms 回弹；
// - 目录未就绪时 ink3 且不可点（enabled=false）。
// - 权限档位用形状区分：只读=闭合锁；工作区读写=闭合锁+铅笔角标；
//   完全访问=开锁+叹号三角角标（warn）。角标 12dp。
import 'package:flutter/material.dart';

import '../theme.dart';

/// 两个入口的视觉/命中尺寸（测试与实现共用，避免魔法数字漂移）。
const double composerConfigHitSize = 44;
const double composerConfigTileSize = 32;
const double composerConfigGlyphSize = 19;

/// 权限角标实际取值：12dp（设计稿 v2 规格；若真机偏小按 SPEC 可放大到 13dp）。
const double composerPermissionBadgeSize = 12;

/// 权限档位（只影响图标形状，不改权限语义）。
enum ComposerPermissionTier { readOnly, workspaceWrite, dangerFullAccess }

/// 模型入口：等轴测立方体。
class ComposerModelButton extends StatelessWidget {
  final String semanticsLabel;
  final bool enabled;

  /// 目录未就绪时仍可点（进入抽屉可重试），只降低图形对比度提示状态。
  final bool ready;
  final VoidCallback onTap;

  /// 32dp 视觉块在 44dp 命中区内的对齐方式（输入栏无麦克风时行高 32，需贴底对齐）。
  final Alignment tileAlignment;

  const ComposerModelButton({
    super.key,
    required this.semanticsLabel,
    required this.onTap,
    this.enabled = true,
    this.ready = true,
    this.tileAlignment = Alignment.center,
  });

  @override
  Widget build(BuildContext context) {
    return _ConfigTile(
      semanticsLabel: semanticsLabel,
      enabled: enabled,
      ready: ready,
      tileAlignment: tileAlignment,
      onTap: onTap,
      glyphBuilder: (color) => CustomPaint(
        size: const Size.square(composerConfigTileSize),
        painter: _CubePainter(color),
      ),
    );
  }
}

/// 权限入口：锁 + 档位角标。
class ComposerPermissionButton extends StatelessWidget {
  final String semanticsLabel;
  final bool enabled;

  /// 目录未就绪时仍可点（进入抽屉可重试），只降低图形对比度提示状态。
  final bool ready;
  final VoidCallback onTap;
  final ComposerPermissionTier tier;

  /// 32dp 视觉块在 44dp 命中区内的对齐方式（输入栏无麦克风时行高 32，需贴底对齐）。
  final Alignment tileAlignment;

  const ComposerPermissionButton({
    super.key,
    required this.semanticsLabel,
    required this.onTap,
    this.enabled = true,
    this.ready = true,
    this.tier = ComposerPermissionTier.workspaceWrite,
    this.tileAlignment = Alignment.center,
  });

  @override
  Widget build(BuildContext context) {
    return _ConfigTile(
      semanticsLabel: semanticsLabel,
      enabled: enabled,
      ready: ready,
      tileAlignment: tileAlignment,
      onTap: onTap,
      glyphBuilder: (color) => CustomPaint(
        size: const Size.square(composerConfigTileSize),
        painter: _LockPainter(
          color: color,
          tier: tier,
          surface: DshColors.surface(context),
          line: DshColors.line(context),
          warn: DshColors.warn(context),
        ),
      ),
    );
  }
}

class _ConfigTile extends StatefulWidget {
  final String semanticsLabel;
  final bool enabled;
  final bool ready;
  final Alignment tileAlignment;
  final VoidCallback onTap;
  final Widget Function(Color color) glyphBuilder;

  const _ConfigTile({
    required this.semanticsLabel,
    required this.enabled,
    this.ready = true,
    this.tileAlignment = Alignment.center,
    required this.onTap,
    required this.glyphBuilder,
  });

  @override
  State<_ConfigTile> createState() => _ConfigTileState();
}

class _ConfigTileState extends State<_ConfigTile> {
  static const _pressedFill = Color(0xFF2B333D);
  static const _duration = Duration(milliseconds: 120);
  bool _pressed = false;

  void _setPressed(bool value) {
    if (!mounted || _pressed == value) return;
    setState(() => _pressed = value);
  }

  @override
  Widget build(BuildContext context) {
    final enabled = widget.enabled;
    final color = enabled ? DshColors.ink2(context) : DshColors.ink3(context);
    return Semantics(
      container: true,
      button: true,
      enabled: enabled,
      label: widget.semanticsLabel,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTapDown: enabled ? (_) => _setPressed(true) : null,
        onTapUp: enabled ? (_) => _setPressed(false) : null,
        onTapCancel: enabled ? () => _setPressed(false) : null,
        onTap: enabled ? widget.onTap : null,
        // 「只响应短按」：长按由系统 LongPress 识别器吞掉，不打开抽屉，
        // 也不参与 #187 的 1s 停止/插话状态机。
        onLongPress: enabled ? () {} : null,
        child: SizedBox(
          width: composerConfigHitSize,
          height: composerConfigHitSize,
          child: Align(
            alignment: widget.tileAlignment,
            child: AnimatedScale(
              scale: _pressed ? 0.92 : 1,
              duration: _duration,
              curve: Curves.easeOut,
              child: AnimatedContainer(
                duration: _duration,
                width: composerConfigTileSize,
                height: composerConfigTileSize,
                decoration: BoxDecoration(
                  color: _pressed ? _pressedFill : DshColors.line(context),
                  borderRadius: BorderRadius.circular(9),
                ),
                child: ExcludeSemantics(
                  child: Opacity(
                    // 目录未就绪：图形降一档对比度（tile 底不变、仍可点），
                    // 与无障碍 label 的「点按可重试」形成双通道提示。
                    opacity: widget.ready ? 1 : 0.55,
                    child: widget.glyphBuilder(color),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 等轴测立方体：六边形轮廓 + 中心到三个顶点的棱线。
class _CubePainter extends CustomPainter {
  final Color color;
  const _CubePainter(this.color);

  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    canvas.scale(size.width / composerConfigTileSize);
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2
      ..strokeJoin = StrokeJoin.round
      ..strokeCap = StrokeCap.round;
    // 19dp 图形居中：外框 6.5..25.5。
    const top = Offset(16, 6.5);
    const upperRight = Offset(25.5, 11.25);
    const lowerRight = Offset(25.5, 20.75);
    const bottom = Offset(16, 25.5);
    const lowerLeft = Offset(6.5, 20.75);
    const upperLeft = Offset(6.5, 11.25);
    const center = Offset(16, 16);
    final outline = Path()
      ..moveTo(top.dx, top.dy)
      ..lineTo(upperRight.dx, upperRight.dy)
      ..lineTo(lowerRight.dx, lowerRight.dy)
      ..lineTo(bottom.dx, bottom.dy)
      ..lineTo(lowerLeft.dx, lowerLeft.dy)
      ..lineTo(upperLeft.dx, upperLeft.dy)
      ..close();
    canvas.drawPath(outline, paint);
    canvas.drawLine(center, upperLeft, paint);
    canvas.drawLine(center, upperRight, paint);
    canvas.drawLine(center, bottom, paint);
    canvas.restore();
  }

  @override
  bool shouldRepaint(_CubePainter oldDelegate) => oldDelegate.color != color;
}

/// 锁 + 档位角标。开锁：锁梁右侧断开；闭合锁：两侧竖梁落到锁体。
class _LockPainter extends CustomPainter {
  final Color color;
  final ComposerPermissionTier tier;
  final Color surface;
  final Color line;
  final Color warn;

  const _LockPainter({
    required this.color,
    required this.tier,
    required this.surface,
    required this.line,
    required this.warn,
  });

  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    canvas.scale(size.width / composerConfigTileSize);
    final fill = Paint()
      ..color = color
      ..style = PaintingStyle.fill;
    final stroke = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;

    // 锁体：实心圆角矩形（19dp 图形范围内的下半部）。
    canvas.drawRRect(
      RRect.fromRectAndRadius(
        const Rect.fromLTWH(9, 15.2, 14, 8.8),
        const Radius.circular(1.9),
      ),
      fill,
    );

    // 锁梁：闭合=两侧竖梁落到锁体；完全访问=右侧断开。
    final open = tier == ComposerPermissionTier.dangerFullAccess;
    final shackle = Path()
      ..moveTo(11, 15.2)
      ..lineTo(11, 11.6)
      ..arcToPoint(
        open ? const Offset(20.2, 10.6) : const Offset(21, 11.6),
        radius: const Radius.circular(5),
        clockwise: true,
      );
    if (!open) shackle.lineTo(21, 15.2);
    canvas.drawPath(shackle, stroke);

    if (tier != ComposerPermissionTier.readOnly) {
      _paintBadge(canvas);
    }
    canvas.restore();
  }

  void _paintBadge(Canvas canvas) {
    // 12dp 圆：中心位于 tile 右下 (+9,+9)dp → (23,23)，填充 surface、2dp line 描边。
    const center = Offset(23, 23);
    const radius = composerPermissionBadgeSize / 2;
    canvas.drawCircle(
      center,
      radius,
      Paint()
        ..color = surface
        ..style = PaintingStyle.fill,
    );
    canvas.drawCircle(
      center,
      radius,
      Paint()
        ..color = line
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2,
    );

    if (tier == ComposerPermissionTier.workspaceWrite) {
      // 铅笔：2dp 斜线（灰度下也可与锁体区分）。
      canvas.drawLine(
        const Offset(20.3, 25.3),
        const Offset(25.3, 20.3),
        Paint()
          ..color = color
          ..style = PaintingStyle.stroke
          ..strokeWidth = 2
          ..strokeCap = StrokeCap.round,
      );
    } else {
      // 完全访问：叹号三角（warn）。
      final triangle = Path()
        ..moveTo(23, 19.4)
        ..lineTo(26.4, 25.2)
        ..lineTo(19.6, 25.2)
        ..close();
      canvas.drawPath(
        triangle,
        Paint()
          ..color = warn
          ..style = PaintingStyle.fill,
      );
      final markPaint = Paint()
        ..color = surface
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.3
        ..strokeCap = StrokeCap.round;
      canvas.drawLine(
        const Offset(23, 21.4),
        const Offset(23, 23.1),
        markPaint,
      );
      canvas.drawCircle(const Offset(23, 24.3), 0.7, Paint()..color = surface);
    }
  }

  @override
  bool shouldRepaint(_LockPainter oldDelegate) =>
      oldDelegate.color != color ||
      oldDelegate.tier != tier ||
      oldDelegate.surface != surface ||
      oldDelegate.line != line ||
      oldDelegate.warn != warn;
}
