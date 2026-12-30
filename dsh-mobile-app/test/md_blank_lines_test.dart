// GitLab #282：Markdown 空行只作为块边界，不再被渲染成字面空行。
//
// 覆盖末尾 \n / \n\n / 连续空行、段落间空行、列表/表格前后空行、代码块内空行保留、
// 首尾空白、单换行与段落底部 padding 语义；通过块数与实际布局高度对比确认无额外空白。
import 'package:dsh_mobile_app/md.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class _Rendered {
  final int blocks;
  final double height;
  const _Rendered(this.blocks, this.height);
}

Future<_Rendered> _render(
  WidgetTester tester,
  String md, {
  double width = 360,
}) async {
  var blocks = 0;
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: Center(
          child: SizedBox(
            width: width,
            child: Builder(
              builder: (context) {
                final widgets = renderMarkdownBlocks(md, context);
                blocks = widgets.length;
                return SingleChildScrollView(
                  child: Column(
                    key: const ValueKey('md-blocks'),
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: widgets,
                  ),
                );
              },
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
  return _Rendered(
    blocks,
    tester.getSize(find.byKey(const ValueKey('md-blocks'))).height,
  );
}

Finder _codeText(String text) => find.byWidgetPredicate(
  (w) => w is Text && w.style?.fontFamily == 'monospace' && w.data == text,
);

void main() {
  group('Markdown 空行处理（GitLab #282）', () {
    testWidgets('末尾 \\n / \\n\\n / 连续空行不产生额外块或额外高度', (tester) async {
      final plain = await _render(tester, '结论一句话。');
      expect(plain.blocks, 1);
      expect(find.textContaining('结论一句话。'), findsOneWidget);

      for (final text in [
        '结论一句话。\n',
        '结论一句话。\n\n',
        '结论一句话。\n\n\n',
        '结论一句话。\n \n\t\n\n',
      ]) {
        final rendered = await _render(tester, text);
        expect(rendered.blocks, plain.blocks, reason: '空行不得生成额外块: $text');
        expect(
          rendered.height,
          closeTo(plain.height, 0.001),
          reason: '首尾空行不得增加高度: $text',
        );
      }
    });

    testWidgets('仅空行文本无 blocks；首尾/区块空白折叠', (tester) async {
      final empty = await _render(tester, '\n\n \n\t\n');
      expect(empty.blocks, 0);
      expect(empty.height, 0);

      final plain = await _render(tester, '第一段');
      final padded = await _render(tester, '\n\n  \n第一段\n\n \n');
      expect(padded.blocks, 1);
      expect(padded.height, closeTo(plain.height, 0.001));
    });

    testWidgets('段落间空行拆成独立段落并保留底部 padding；连续空行折叠', (tester) async {
      final noGap = await _render(tester, '第一段\n第二段');
      expect(noGap.blocks, 1, reason: '单换行仍在同一段内');

      final oneGap = await _render(tester, '第一段\n\n第二段');
      expect(oneGap.blocks, 2);
      expect(find.textContaining('第一段'), findsOneWidget);
      expect(find.textContaining('第二段'), findsOneWidget);
      expect(
        find.byWidgetPredicate(
          (w) => w is Padding && w.padding == const EdgeInsets.only(bottom: 8),
        ),
        findsNWidgets(2),
        reason: '两个段落块各自保留统一 bottom:8',
      );

      final manyGap = await _render(tester, '第一段\n\n\n \n\t\n第二段\n\n');
      expect(manyGap.blocks, 2);
      expect(manyGap.height, closeTo(oneGap.height, 0.001));
    });

    testWidgets('列表前后空行：列表不被拆散/不生成空段落，后续段落间距一致', (tester) async {
      final listOnly = await _render(tester, '- 项一\n- 项二');
      expect(listOnly.blocks, 1);
      final paddedList = await _render(tester, '\n\n- 项一\n- 项二\n\n\n');
      expect(paddedList.blocks, 1);
      expect(paddedList.height, closeTo(listOnly.height, 0.001));

      final listThenPara = await _render(tester, '- 项一\n- 项二\n后续段落');
      expect(listThenPara.blocks, 2);
      final paddedListThenPara = await _render(
        tester,
        '\n\n- 项一\n- 项二\n\n \n后续段落\n\n',
      );
      expect(paddedListThenPara.blocks, 2);
      expect(paddedListThenPara.height, closeTo(listThenPara.height, 0.001));
    });

    testWidgets('松散有序列表：空行不重新编号；列表类型变化才断开', (tester) async {
      final loose = await _render(tester, '1. 第一项\n\n2. 第二项');
      expect(loose.blocks, 1, reason: '空行不能把有序列表拆成两个从 1 开始的列表');
      expect(find.text('1.'), findsOneWidget);
      expect(find.text('2.'), findsOneWidget);
      expect(
        find.textContaining('第一项'),
        findsOneWidget,
      );
      expect(find.textContaining('第二项'), findsOneWidget);

      final mixed = await _render(tester, '- 无序项\n\n1. 有序项');
      expect(mixed.blocks, 2, reason: '无序与有序列表之间必须断开');
      expect(find.text('•'), findsOneWidget);
      expect(find.text('1.'), findsOneWidget);
    });

    testWidgets('表格前后空行：不产生空段落/额外高度', (tester) async {
      const table = '| A | B |\n|---|---|\n| 1 | 2 |';
      final tableOnly = await _render(tester, table);
      expect(tableOnly.blocks, 1);
      final paddedTable = await _render(tester, '\n\n$table\n\n\n');
      expect(paddedTable.blocks, 1);
      expect(paddedTable.height, closeTo(tableOnly.height, 0.001));

      final tableThenPara = await _render(tester, '$table\n后续段落');
      expect(tableThenPara.blocks, 2);
      final paddedTableThenPara = await _render(
        tester,
        '\n\n$table\n\n \n后续段落\n\n',
      );
      expect(paddedTableThenPara.blocks, 2);
      expect(paddedTableThenPara.height, closeTo(tableThenPara.height, 0.001));
    });

    testWidgets('代码块内空行保留；代码块外首尾空行不增加高度', (tester) async {
      const code = '```text\n第一行\n\n\n第三行\n```';
      final rendered = await _render(tester, code);
      expect(rendered.blocks, 1);
      expect(_codeText('第一行\n\n\n第三行'), findsOneWidget);

      final padded = await _render(tester, '\n\n$code\n\n \n');
      expect(padded.blocks, 1);
      expect(_codeText('第一行\n\n\n第三行'), findsOneWidget);
      expect(padded.height, closeTo(rendered.height, 0.001));

      final blankOnlyCode = await _render(tester, '```\n\n\n```');
      expect(blankOnlyCode.blocks, 1);
      expect(_codeText('\n'), findsOneWidget);
    });

    testWidgets('单换行/行内样式语义保留，正常段落间距不丢失', (tester) async {
      final oneLine = await _render(tester, '第一行');
      final twoLines = await _render(tester, '第一行\n第二行');
      expect(twoLines.blocks, 1);
      expect(twoLines.height, greaterThan(oneLine.height));

      final oneParagraph = await _render(tester, '第一段\n第二段');
      final twoParagraphs = await _render(tester, '第一段\n\n第二段');
      expect(twoParagraphs.blocks, 2);
      expect(twoParagraphs.height, greaterThan(oneParagraph.height));

      final inline = await _render(tester, '**加粗** 与 `代码`\n\n第二段');
      expect(inline.blocks, 2);
      expect(find.textContaining('**'), findsNothing);
      expect(find.textContaining('`'), findsNothing);
      expect(find.textContaining('加粗'), findsOneWidget);
      expect(find.textContaining('代码'), findsOneWidget);
    });
  });
}
