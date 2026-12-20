#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <math.h>

// AppKit can lay out the standard window buttons again while a window moves,
// resizes or changes focus. Tao and Wry restore their configured inset on
// redraw/title changes, but those callbacks do not cover every AppKit layout.
// Observe the native window and converge only when AppKit has moved a button.
static const CGFloat kEdgeInset = 12.0;
// AppKit places the buttons 9pt below the adjusted title container.
static const CGFloat kTitleBarExtraHeight = kEdgeInset + 9.0;
static const void *kObserverKey = &kObserverKey;

@interface AssistantTrafficLightObserver : NSObject
@property (nonatomic, weak) NSWindow *window;
@property (nonatomic, strong) NSHashTable<NSView *> *trackedViews;
@property (nonatomic) BOOL restoreScheduled;
@property (nonatomic) BOOL restoringPosition;
- (void)restorePosition;
@end

@implementation AssistantTrafficLightObserver

- (void)restorePosition {
  NSWindow *window = self.window;
  if (!window || (window.styleMask & NSWindowStyleMaskFullScreen)) return;
  NSButton *close = [window standardWindowButton:NSWindowCloseButton];
  NSButton *minimize = [window standardWindowButton:NSWindowMiniaturizeButton];
  NSButton *zoom = [window standardWindowButton:NSWindowZoomButton];
  if (!close || !minimize || !zoom) return;
  NSView *container = close.superview.superview;
  if (!container) return;

  // Keep AppKit's title-bar overlay over the buttons only. Its full-window
  // container can otherwise cover scrolled WebView content on newer macOS.
  window.titlebarAppearsTransparent = YES;
  container.clipsToBounds = YES;

  // The last AppKit title-bar layout may run after the window's resize/move
  // notification. Observe the actual views so that layout also gets corrected
  // when the window has become idle.
  if (!self.trackedViews) self.trackedViews = [NSHashTable weakObjectsHashTable];
  for (NSView *view in @[close, minimize, zoom, close.superview, container]) {
    [view setPostsFrameChangedNotifications:YES];
    [view setPostsBoundsChangedNotifications:YES];
    [self.trackedViews addObject:view];
  }

  self.restoringPosition = YES;
  NSRect frame = container.frame;
  CGFloat height = NSHeight(close.frame) + kTitleBarExtraHeight;
  CGFloat originY = NSHeight(window.frame) - height;
  CGFloat gap = NSMinX(minimize.frame) - NSMinX(close.frame);
  if (gap < 12 || gap > 30) gap = 20;
  CGFloat width = kEdgeInset * 2 + 2 * gap + NSWidth(zoom.frame);
  if (fabs(NSHeight(frame) - height) > 0.25 || fabs(NSMinY(frame) - originY) > 0.25 || fabs(NSWidth(frame) - width) > 0.25) {
    frame.size.height = height;
    frame.size.width = width;
    frame.origin.y = originY;
    container.frame = frame;
  }

  NSArray<NSButton *> *buttons = @[close, minimize, zoom];
  for (NSUInteger index = 0; index < buttons.count; index++) {
    NSButton *button = buttons[index];
    NSPoint origin = button.frame.origin;
    CGFloat x = kEdgeInset + index * gap;
    CGFloat y = height - NSHeight(button.frame) - kEdgeInset;
    if (fabs(origin.x - x) > 0.25 || fabs(origin.y - y) > 0.25) {
      [button setFrameOrigin:NSMakePoint(x, y)];
    }
  }
  self.restoringPosition = NO;
}

- (void)scheduleRestore {
  if (self.restoreScheduled) return;
  self.restoreScheduled = YES;
  dispatch_async(dispatch_get_main_queue(), ^{
    self.restoreScheduled = NO;
    [self restorePosition];
  });
}

- (void)viewChanged:(NSNotification *)notification {
  if (!self.restoringPosition && [self.trackedViews containsObject:notification.object]) {
    [self scheduleRestore];
  }
}

- (void)windowChanged:(NSNotification *)notification {
  // AppKit may reset the controls after dispatching the window notification.
  [self scheduleRestore];
  if ([notification.name isEqualToString:NSWindowDidEndLiveResizeNotification]) {
    // The final AppKit layout can run on the next display turn after the
    // end-live-resize notification. Recheck once after that turn has settled.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.05 * NSEC_PER_SEC)),
                   dispatch_get_main_queue(), ^{ [self restorePosition]; });
  }
}

- (void)dealloc {
  [[NSNotificationCenter defaultCenter] removeObserver:self];
}

@end

void assistant_install_traffic_light_guard(void *windowPointer) {
  NSWindow *window = (__bridge NSWindow *)windowPointer;
  if (!window || objc_getAssociatedObject(window, kObserverKey)) return;
  AssistantTrafficLightObserver *observer = [AssistantTrafficLightObserver new];
  observer.window = window;
  objc_setAssociatedObject(window, kObserverKey, observer, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
  for (NSNotificationName name in @[NSWindowDidMoveNotification, NSWindowDidResizeNotification,
                                     NSWindowDidEndLiveResizeNotification, NSWindowDidBecomeKeyNotification,
                                     NSWindowDidUpdateNotification,
                                     NSWindowDidExitFullScreenNotification]) {
    [center addObserver:observer selector:@selector(windowChanged:) name:name object:window];
  }
  [center addObserver:observer selector:@selector(viewChanged:) name:NSViewFrameDidChangeNotification object:nil];
  [center addObserver:observer selector:@selector(viewChanged:) name:NSViewBoundsDidChangeNotification object:nil];
  [observer restorePosition];
}
