// #272：插件落后的对齐提示统一指向电脑端 DSH 插件页；覆盖 320dp / 2.0x / 深色与英文。
import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/screens/home_screen.dart';
import 'package:dsh_mobile_app/screens/settings_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:dsh_mobile_app/version_alignment.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'settings_tabs_helper.dart';

const _alignment = AppAlignment(
  state: AlignmentState.pluginOutdated,
  appVersion: '3.5.0+90',
  pluginVersion: '3.5.0-alpha.4',
  reason: 'plugin-older-than-app',
);

Future<AppStore> _store() async {
  final store = AppStore(apiClient: Api());
  await store.loadPrefs();
  store.api.pluginVersion = _alignment.pluginVersion;
  store.api.alignment = _alignment;
  return store;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    L10n.lang = 'zh';
  });

  for (final scenario in [
    (
      lang: 'zh',
      expected: '请在电脑端 DSH 插件页更新 dsh-mobile-remote 后重试',
      old: '请在电脑上更新插件并重启',
    ),
    (
      lang: 'en',
      expected:
          'Update dsh-mobile-remote on the desktop DSH Plugins page, then retry',
      old: 'update the plugin on your computer',
    ),
  ]) {
    testWidgets(
      '首页 pluginOutdated 横幅 320dp/2.0x/深色（${scenario.lang}）不截断、无溢出',
      (tester) async {
        L10n.lang = scenario.lang;
        tester.view.physicalSize = const Size(320, 700);
        tester.view.devicePixelRatio = 1.0;
        tester.platformDispatcher.textScaleFactorTestValue = 2.0;
        addTearDown(tester.view.reset);
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        final store = await _store();
        addTearDown(store.dispose);
        L10n.lang = scenario.lang;
        await tester.pumpWidget(
          MaterialApp(
            theme: DshTheme.forSkin(DshSkin.dsh, Brightness.dark),
            home: HomeScreen(
              store: store,
              visible: true,
              onOpenSession: () {},
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 120));
        expect(find.text(scenario.expected), findsOneWidget);
        expect(find.textContaining(scenario.old), findsNothing);
        // 插件落后横幅不受 2 行截断：maxLines 为 null / 无 ellipsis。
        final text = tester.widget<Text>(find.text(scenario.expected));
        expect(text.maxLines, isNull);
        expect(text.overflow, isNot(TextOverflow.ellipsis));
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets('设置页版本尾注 pluginOutdated 指向电脑端 DSH 插件页（英文）', (
    tester,
  ) async {
    final store = await _store();
    addTearDown(store.dispose);
    L10n.lang = 'en';
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.forSkin(DshSkin.dsh, Brightness.light),
        home: Scaffold(
          body: SettingsScreen(store: store, onReconfigure: () async {}),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await selectSettingsTab(tester, '通用');
    final note = find.textContaining(
      'plugin needs update: update dsh-mobile-remote on the desktop DSH Plugins page',
    );
    await tester.scrollUntilVisible(
      note,
      240,
      scrollable: find.byType(Scrollable).first,
    );
    expect(
      note,
      findsOneWidget,
    );
    expect(find.textContaining('插件需更新'), findsNothing);
    expect(tester.takeException(), isNull);
  });
}
