// Spliced into the generated gen/apple/Sources/assistant-mobile/main.mm by
// scripts/ios-generated-project.mjs after every `tauri ios init`.
//
// Work around a tao 0.35.3 use-after-free in the iOS scene lifecycle (fatal on
// iOS 27, which requires UIApplicationSceneManifest adoption):
// `configuration_for_connecting_scene_session` (tao src/platform_impl/ios/view.rs)
// returns `Retained::as_ptr(&config)` and drops `config` before UIKit reads the
// return value, instead of returning it with `Retained::autorelease_return`.
// UIKit then crashes in objc_retain under -[UIApplication _connectUISceneFromFBSScene:].
// The swizzle below gives the TaoScene configuration one extra autoreleased
// reference so it survives until the current autorelease pool drains.
//
// Remove this file and its splice once the app depends on a tao release that
// autoreleases the returned UISceneConfiguration.
#import <UIKit/UIKit.h>
#import <CoreFoundation/CoreFoundation.h>
#import <objc/runtime.h>

@interface UISceneConfiguration (TaoSceneAutoreleaseFix)
@end

@implementation UISceneConfiguration (TaoSceneAutoreleaseFix)
+ (void)load {
	Method original = class_getClassMethod(self, @selector(configurationWithName:sessionRole:));
	Method replacement = class_getClassMethod(self, @selector(tao_configurationWithName:sessionRole:));
	if (original && replacement) {
		method_exchangeImplementations(original, replacement);
	}
}

+ (instancetype)tao_configurationWithName:(NSString *)name sessionRole:(UISceneSessionRole)sessionRole {
	UISceneConfiguration *config = [self tao_configurationWithName:name sessionRole:sessionRole];
	if (config != nil && [name isEqualToString:@"TaoScene"]) {
		CFAutorelease(CFRetain((__bridge CFTypeRef)config));
	}
	return config;
}
@end
