// Screen visits (plan v2, Task 3, decisions V1 and V4). A visit is one trace: its root span
// `screen <route>` lasts until the next screen or the app pausing, a child `screen load <route>`
// ends at the first frame after the push, and HTTP calls during the visit attach to the root.
// Frame counts and memory are attributes of the root span: public keys cannot send metrics.
import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';

import 'core/anonymize.dart';
import 'core/scrub.dart';
import 'core/trace.dart';
import 'memory.dart';

class ScreenTracker {
  ScreenTracker({
    required Tracer? tracer,
    void Function(String path)? onScreen,
    int? Function()? memory,
    void Function(VoidCallback callback)? postFrame,
  })  : // Named parameters cannot be private, so these cannot be initializing formals.
        // ignore: prefer_initializing_formals
        _tracer = tracer,
        // ignore: prefer_initializing_formals
        _onScreen = onScreen,
        _memory = memory ?? residentMemory,
        _postFrame = postFrame ?? ((cb) => SchedulerBinding.instance.addPostFrameCallback((_) => cb()));

  /// Frame budget at 60 Hz; a frame whose build or raster takes longer is slow.
  static const slowFrame = Duration(microseconds: 16667);

  /// A frame this long reads as the app freezing.
  static const frozenFrame = Duration(milliseconds: 700);

  final Tracer? _tracer;
  final void Function(String)? _onScreen;
  final int? Function() _memory;
  final void Function(VoidCallback) _postFrame;

  String? _name;
  Span? _visit;
  bool _paused = false;
  int _frames = 0, _slow = 0, _frozen = 0;

  /// The top page route changed to [routeName].
  void enter(String? routeName) {
    try {
      final name = routeName == null || routeName.isEmpty ? '(unnamed)' : scrubText(anonymizePath(routeName));
      _endVisit();
      _name = name;
      _paused = false;
      _startVisit();
      _onScreen?.call(name);
    } catch (_) {
      // Never into the app's navigation.
    }
  }

  void pause() {
    if (_paused) return;
    _paused = true;
    _endVisit();
  }

  void resume() {
    if (!_paused || _name == null) return;
    _paused = false;
    _startVisit(load: false); // back from the background: a new visit, not a screen load
  }

  void onFrames(List<FrameTiming> timings) {
    if (_visit == null) return;
    for (final t in timings) {
      _frames++;
      if (t.totalSpan >= frozenFrame) _frozen++;
      if (t.buildDuration > slowFrame || t.rasterDuration > slowFrame) _slow++;
    }
  }

  void close() => _endVisit();

  void _startVisit({bool load = true}) {
    final tracer = _tracer;
    if (tracer == null) return;
    final name = _name!;
    final visit = _visit = tracer.startSpan('screen $name', attributes: {'screen.name': name});
    tracer.current = visit;
    if (!load) return;
    final loadSpan = tracer.startSpan('screen load $name', parent: visit, attributes: {'screen.name': name});
    _postFrame(loadSpan.end);
  }

  void _endVisit() {
    final visit = _visit;
    if (visit == null) return;
    _visit = null;
    visit
      ..setAttribute('frames.total', _frames)
      ..setAttribute('frames.slow', _slow)
      ..setAttribute('frames.frozen', _frozen);
    final rss = _memory();
    if (rss != null) visit.setAttribute('process.memory.rss', rss);
    visit.end();
    _frames = _slow = _frozen = 0;
    if (identical(_tracer?.current, visit)) _tracer!.current = null;
  }
}

/// Reports page-route changes to [tracker] (`MaterialApp(navigatorObservers: [...])`).
/// Dialogs and other popup routes do not change the screen.
class ScreenObserver extends NavigatorObserver {
  ScreenObserver(this.tracker);

  final ScreenTracker? Function() tracker;

  void _top(Route<dynamic>? route) {
    if (route is PageRoute) tracker()?.enter(route.settings.name);
  }

  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) => _top(route);

  @override
  void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) {
    if (route is PageRoute) _top(previousRoute);
  }

  // Observers are told after the history is updated, so isCurrent says whether the route now
  // on top is the one in question (the replaced or removed route has already left).
  @override
  void didReplace({Route<dynamic>? newRoute, Route<dynamic>? oldRoute}) {
    if (newRoute?.isCurrent ?? false) _top(newRoute);
  }

  @override
  void didRemove(Route<dynamic> route, Route<dynamic>? previousRoute) {
    if (route is PageRoute && (previousRoute?.isCurrent ?? false)) _top(previousRoute);
  }
}
