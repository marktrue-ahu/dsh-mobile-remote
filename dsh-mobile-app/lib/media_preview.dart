// issue #277（#276 B）：Android 隔离进程 PDF 页面预览最小切片。
//
// 只负责渲染单页 PNG：PDF 字节经 `dsh/files` 的 `pdfPage` 交给原生隔离服务，
// 主进程不解析 PDF；页面创建/销毁或翻页后迟到响应按请求代号丢弃。

import 'dart:typed_data';

import 'package:flutter/material.dart';

import 'file_preview.dart';
import 'l10n.dart';

/// PDF/图片媒体预览的源字节上限（与宿主 /turn-file 前缀读取和隔离服务输入一致）。
const int previewMediaLimit = 8 * 1024 * 1024;

/// 单页 PNG 输出的上限（与原生父进程读取校验一致）。
const int _pdfPageMaxBytes = 12 * 1024 * 1024;

const Duration _pdfPageTimeout = Duration(seconds: 15);

bool isPdf(String name) => name.toLowerCase().endsWith('.pdf');

/// 隔离进程 PDF 页面预览：按需渲染当前页，失败/超时回退 [fallback]。
class PdfPreview extends StatefulWidget {
  const PdfPreview({super.key, required this.bytes, required this.fallback});

  final Uint8List bytes;
  final Widget fallback;

  @override
  State<PdfPreview> createState() => _PdfPreviewState();
}

class _PdfPreviewState extends State<PdfPreview> {
  int _page = 0;
  int _pages = 0;
  Uint8List? _image;
  bool _failed = false;
  int _generation = 0;

  @override
  void initState() {
    super.initState();
    if (widget.bytes.isEmpty || widget.bytes.length > previewMediaLimit) {
      _failed = true;
    } else {
      _render(0);
    }
  }

  @override
  void dispose() {
    _generation += 1;
    super.dispose();
  }

  Future<void> _render(int index) async {
    if (!mounted) return;
    final generation = ++_generation;
    setState(() {
      _image = null;
      _page = index;
      _failed = false;
    });
    try {
      final data = await filePreviewChannel
          .invokeMapMethod<String, dynamic>('pdfPage', {
            'bytes': widget.bytes,
            'page': index,
          })
          .timeout(_pdfPageTimeout);
      if (!mounted || generation != _generation) return;
      final count = data?['count'];
      final png = data?['png'];
      if (count is! int ||
          count <= index ||
          png is! Uint8List ||
          png.isEmpty ||
          png.length > _pdfPageMaxBytes) {
        throw const FormatException('Invalid PDF page response');
      }
      setState(() {
        _pages = count;
        _image = png;
      });
    } catch (_) {
      if (mounted && generation == _generation) {
        setState(() => _failed = true);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_failed) return widget.fallback;
    final image = _image;
    if (image == null) {
      return const Center(child: CircularProgressIndicator());
    }
    final generation = _generation;
    return Column(
      children: [
        Expanded(
          child: InteractiveViewer(
            key: ValueKey(_page),
            maxScale: 6,
            child: Center(
              child: Image.memory(
                image,
                fit: BoxFit.contain,
                errorBuilder: (_, _, _) {
                  WidgetsBinding.instance.addPostFrameCallback((_) {
                    if (mounted && generation == _generation && !_failed) {
                      setState(() => _failed = true);
                    }
                  });
                  return const SizedBox.shrink();
                },
              ),
            ),
          ),
        ),
        Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            IconButton(
              key: const Key('pdf-prev'),
              tooltip: L10n.t('上一页', 'Previous page'),
              icon: const Icon(Icons.chevron_left),
              onPressed: _page > 0 ? () => _render(_page - 1) : null,
            ),
            Text(
              '${_page + 1} / $_pages',
              key: const Key('pdf-page-indicator'),
            ),
            IconButton(
              key: const Key('pdf-next'),
              tooltip: L10n.t('下一页', 'Next page'),
              icon: const Icon(Icons.chevron_right),
              onPressed: _page + 1 < _pages ? () => _render(_page + 1) : null,
            ),
          ],
        ),
      ],
    );
  }
}
