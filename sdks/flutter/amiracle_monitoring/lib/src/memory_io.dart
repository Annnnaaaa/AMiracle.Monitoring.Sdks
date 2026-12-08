import 'dart:io';

int? residentMemory() {
  try {
    return ProcessInfo.currentRss;
  } catch (_) {
    return null;
  }
}
