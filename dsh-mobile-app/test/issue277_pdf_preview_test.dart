// issue #277（#276 B）：Android 隔离 PDF 页面预览最小切片。
//
// 覆盖：PdfPreview 首屏/翻页/末页、失败/超时/空响应/通道异常/fallback、迟到响应
// 丢弃；turn_file_preview 轮末坐标 PDF 分支（超限/通道失败回退信息卡+下载）、
// absolutePath 不加载 PDF；英文/320dp/2.0x/深色无溢出。

import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/file_preview.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/media_preview.dart';
import 'package:dsh_mobile_app/screens/turn_file_preview_screen.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:dsh_mobile_app/turn_tail.dart';
import 'package:dsh_mobile_app/widgets/file_info_card.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _coordinate = TurnFileCoordinate(
  sessionId: 's1',
  kind: TurnFileKind.presented,
  seq: 3,
  index: 0,
);

final Uint8List _png = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAF9Z2ZkAAAAASUVORK5CYII=',
);

final Uint8List _pdfBytes = Uint8List.fromList(utf8.encode('%PDF-1.7\n'));

Future<void> _settle(WidgetTester tester, {int frames = 12}) async {
  for (var i = 0; i < frames; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

Future<void> _pumpPdf(
  WidgetTester tester, {
  required Uint8List bytes,
  Widget? fallback,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: PdfPreview(
          key: UniqueKey(),
          bytes: bytes,
          fallback: fallback ?? const Text('fallback'),
        ),
      ),
    ),
  );
  await _settle(tester);
}

class _PdfBackend {
  _PdfBackend(this.bytes);

  final Uint8List bytes;
  final List<Uri> requests = [];

  late final Api api = Api(client: MockClient(_handle))
    ..baseUrl = 'http://pdf277.test'
    ..path = '/m'
    ..token = '';

  Future<http.Response> _handle(http.Request request) async {
    requests.add(request.url);
    final path = request.url.path;
    if (path == '/m/api/turn-file' || path == '/m/api/files') {
      return http.Response.bytes(
        bytes,
        200,
        headers: {
          'content-type': 'application/pdf',
          'content-length': '${bytes.length}',
        },
      );
    }
    return http.Response(
      jsonEncode({'error': 'not-found'}),
      404,
      headers: {'content-type': 'application/json'},
    );
  }
}

Future<void> _pumpTurnPdf(
  WidgetTester tester,
  _PdfBackend backend, {
  bool absolutePath = false,
  Size size = const Size(390, 844),
  double textScale = 1.0,
  ThemeData? theme,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  final screen = absolutePath
      ? TurnFilePreviewScreen.path(
          api: backend.api,
          path: '/tmp/docs/doc.pdf',
          display: 'docs/doc.pdf',
          name: 'doc.pdf',
        )
      : TurnFilePreviewScreen(
          api: backend.api,
          coordinate: _coordinate,
          display: 'docs/doc.pdf',
          name: 'doc.pdf',
        );
  await tester.pumpWidget(
    MaterialApp(
      theme: theme ?? DshTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(
          size: size,
          textScaler: TextScaler.linear(textScale),
        ),
        child: screen,
      ),
    ),
  );
  await _settle(tester, frames: 16);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

  setUp(() {
    L10n.lang = 'en';
  });
  tearDown(() {
    messenger.setMockMethodCallHandler(filePreviewChannel, null);
    L10n.lang = 'zh';
  });

  group('PdfPreview', () {
    test('isPdf 按扩展名识别（大小写不敏感）', () {
      expect(isPdf('doc.pdf'), true);
      expect(isPdf('DOC.PDF'), true);
      expect(isPdf('doc.pdf.txt'), false);
      expect(isPdf('doc.md'), false);
    });

    testWidgets('首屏/翻页/末页：每页经 dsh/files pdfPage 请求，边界按钮禁用', (tester) async {
      final pages = <int>[];
      final sent = <Uint8List>[];
      messenger.setMockMethodCallHandler(filePreviewChannel, (call) async {
        expect(call.method, 'pdfPage');
        final args = Map<String, dynamic>.from(call.arguments as Map);
        pages.add(args['page'] as int);
        sent.add(args['bytes'] as Uint8List);
        return {'count': 3, 'png': _png};
      });
      await _pumpPdf(tester, bytes: _pdfBytes);
      expect(find.byKey(const Key('pdf-page-indicator')), findsOneWidget);
      expect(find.text('1 / 3'), findsOneWidget);
      expect(find.byType(InteractiveViewer), findsOneWidget);
      expect(find.byType(Image), findsOneWidget);
      expect(pages, [0]);
      expect(sent.single, _pdfBytes);
      expect(
        tester.widget<IconButton>(find.byKey(const Key('pdf-prev'))).onPressed,
        isNull,
      );
      expect(
        tester.widget<IconButton>(find.byKey(const Key('pdf-next'))).onPressed,
        isNotNull,
      );

      await tester.tap(find.byKey(const Key('pdf-next')));
      await _settle(tester);
      expect(find.text('2 / 3'), findsOneWidget);
      expect(pages, [0, 1]);

      await tester.tap(find.byKey(const Key('pdf-next')));
      await _settle(tester);
      expect(find.text('3 / 3'), findsOneWidget);
      expect(pages, [0, 1, 2]);
      expect(
        tester.widget<IconButton>(find.byKey(const Key('pdf-next'))).onPressed,
        isNull,
      );
      expect(
        tester.widget<IconButton>(find.byKey(const Key('pdf-prev'))).onPressed,
        isNotNull,
      );

      await tester.tap(find.byKey(const Key('pdf-prev')));
      await _settle(tester);
      expect(find.text('2 / 3'), findsOneWidget);
      expect(pages, [0, 1, 2, 1]);
      expect(tester.takeException(), isNull);
    });

    testWidgets('失败回退：null/异常/缺字段/非法页数/非图/空图/超输出上限', (tester) async {
      final cases = <String, Future<Object?> Function(MethodCall)>{
        'null': (_) async => null,
        'exception': (_) async =>
            throw PlatformException(code: 'pdf-failed', message: 'boom'),
        'missing-fields': (_) async => {'count': 2},
        'bad-page-count': (_) async => {'count': 0, 'png': _png},
        'bad-png-type': (_) async => {'count': 2, 'png': 'not-bytes'},
        'empty-png': (_) async => {'count': 2, 'png': Uint8List(0)},
        'oversize-png': (_) async => {
          'count': 2,
          'png': Uint8List(12 * 1024 * 1024 + 1),
        },
      };
      for (final entry in cases.entries) {
        messenger.setMockMethodCallHandler(filePreviewChannel, entry.value);
        await _pumpPdf(tester, bytes: _pdfBytes);
        expect(find.text('fallback'), findsOneWidget, reason: entry.key);
        expect(find.byType(Image), findsNothing, reason: entry.key);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('空字节与超过 8MiB 源字节：不调用通道，直接 fallback', (tester) async {
      var calls = 0;
      messenger.setMockMethodCallHandler(filePreviewChannel, (call) async {
        calls += 1;
        return {'count': 1, 'png': _png};
      });
      await _pumpPdf(tester, bytes: Uint8List(0));
      expect(find.text('fallback'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await _pumpPdf(tester, bytes: Uint8List(previewMediaLimit + 1));
      expect(find.text('fallback'), findsOneWidget);
      expect(calls, 0);
    });

    testWidgets('15 秒超时回退；迟到响应不覆盖 fallback', (tester) async {
      final completer = Completer<Object?>();
      var calls = 0;
      messenger.setMockMethodCallHandler(filePreviewChannel, (call) {
        calls += 1;
        return completer.future;
      });
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: PdfPreview(
              bytes: _pdfBytes,
              fallback: const Text('fallback'),
            ),
          ),
        ),
      );
      await tester.pump();
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      expect(calls, 1);
      await tester.pump(const Duration(seconds: 16));
      await tester.pump();
      expect(find.text('fallback'), findsOneWidget);
      completer.complete({'count': 1, 'png': _png});
      await tester.pump();
      expect(find.text('fallback'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('页面销毁后迟到响应丢弃，不抛异常', (tester) async {
      final completer = Completer<Object?>();
      messenger.setMockMethodCallHandler(filePreviewChannel, (call) {
        return completer.future;
      });
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: PdfPreview(
              bytes: _pdfBytes,
              fallback: const Text('fallback'),
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.pumpWidget(const SizedBox());
      completer.complete({'count': 1, 'png': _png});
      await tester.pump();
      expect(tester.takeException(), isNull);
    });
  });

  group('turn_file_preview PDF 分支', () {
    testWidgets('轮末坐标 PDF：取前缀并渲染首屏/翻页，下载入口保留', (tester) async {
      final backend = _PdfBackend(_pdfBytes);
      final pages = <int>[];
      messenger.setMockMethodCallHandler(filePreviewChannel, (call) async {
        expect(call.method, 'pdfPage');
        final args = Map<String, dynamic>.from(call.arguments as Map);
        pages.add(args['page'] as int);
        expect(args['bytes'] as Uint8List, _pdfBytes);
        return {'count': 2, 'png': _png};
      });
      await _pumpTurnPdf(tester, backend);
      expect(backend.requests, hasLength(1));
      expect(backend.requests.single.path, '/m/api/turn-file');
      expect(find.byType(PdfPreview), findsOneWidget);
      expect(find.text('1 / 2'), findsOneWidget);
      expect(find.byType(Image), findsOneWidget);
      expect(find.byKey(const Key('turn-file-download')), findsOneWidget);
      expect(find.byType(FileInfoCard), findsNothing);
      expect(pages, [0]);

      await tester.tap(find.byKey(const Key('pdf-next')));
      await _settle(tester);
      expect(find.text('2 / 2'), findsOneWidget);
      expect(pages, [0, 1]);
      expect(tester.takeException(), isNull);
    });

    testWidgets('PDF 通道失败：回退文件信息卡（含提示与下载保留）', (tester) async {
      final backend = _PdfBackend(_pdfBytes);
      messenger.setMockMethodCallHandler(filePreviewChannel, (call) async {
        throw PlatformException(code: 'pdf-failed');
      });
      await _pumpTurnPdf(tester, backend);
      expect(find.byType(PdfPreview), findsOneWidget);
      expect(find.byType(FileInfoCard), findsOneWidget);
      expect(find.textContaining('PDF preview unavailable'), findsOneWidget);
      expect(
        find.byKey(const Key('turn-file-preview-download')),
        findsOneWidget,
      );
      expect(find.byKey(const Key('turn-file-download')), findsOneWidget);
      expect(find.byType(Image), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('PDF 超过 8MiB：不调用隔离通道，回退信息卡可下载', (tester) async {
      final backend = _PdfBackend(Uint8List(previewMediaLimit + 1));
      var channelCalls = 0;
      messenger.setMockMethodCallHandler(filePreviewChannel, (call) async {
        channelCalls += 1;
        return {'count': 1, 'png': _png};
      });
      await _pumpTurnPdf(tester, backend);
      expect(channelCalls, 0);
      expect(find.byType(PdfPreview), findsNothing);
      expect(find.byType(FileInfoCard), findsOneWidget);
      expect(find.textContaining('PDF over 8 MiB'), findsOneWidget);
      expect(
        find.byKey(const Key('turn-file-preview-download')),
        findsOneWidget,
      );
      expect(find.byKey(const Key('turn-file-download')), findsOneWidget);
      expect(find.byType(Image), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('absolutePath PDF：不加载隔离页面，保持信息卡+下载', (tester) async {
      final backend = _PdfBackend(_pdfBytes);
      var channelCalls = 0;
      messenger.setMockMethodCallHandler(filePreviewChannel, (call) async {
        channelCalls += 1;
        return {'count': 1, 'png': _png};
      });
      await _pumpTurnPdf(tester, backend, absolutePath: true);
      expect(channelCalls, 0);
      expect(backend.requests.single.path, '/m/api/files');
      expect(find.byType(PdfPreview), findsNothing);
      expect(find.byType(FileInfoCard), findsOneWidget);
      expect(find.textContaining('PDF preview unavailable'), findsOneWidget);
      expect(
        find.byKey(const Key('turn-file-preview-download')),
        findsOneWidget,
      );
      expect(find.byKey(const Key('turn-file-download')), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('英文 / 320dp / 2.0x / 深色：PDF 预览与翻页无溢出', (tester) async {
      final backend = _PdfBackend(_pdfBytes);
      messenger.setMockMethodCallHandler(filePreviewChannel, (call) async {
        return {'count': 2, 'png': _png};
      });
      await _pumpTurnPdf(
        tester,
        backend,
        size: const Size(320, 640),
        textScale: 2.0,
        theme: DshTheme.dark(),
      );
      expect(find.byType(PdfPreview), findsOneWidget);
      expect(find.text('1 / 2'), findsOneWidget);
      await tester.tap(find.byKey(const Key('pdf-next')));
      await _settle(tester);
      expect(find.text('2 / 2'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });
  });
}
