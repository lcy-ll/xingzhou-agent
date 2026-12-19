// macOS 原生电脑操控桥接实现：直接调用 ApplicationServices / CoreGraphics / AppKit 完成窗口管理、无障碍树扫描与高精度键鼠模拟。
#import "darwin_bridge.h"
#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <unistd.h>

// 将 Objective-C 对象序列化为 UTF-8 C 字符串（调用方负责 free）。
static char *xzToCStringJSON(id obj) {
    if (!obj) return strdup("[]");
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:&err];
    if (!data || err) return strdup("[]");
    NSString *str = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (!str) return strdup("[]");
    char *out = strdup([str UTF8String]);
    [str release];
    return out;
}

int xzCheckAccessibility(int prompt) {
    @autoreleasepool {
        if (prompt) {
            NSDictionary *opts = @{ (__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES };
            return AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts) ? 1 : 0;
        }
        return AXIsProcessTrusted() ? 1 : 0;
    }
}

int xzCheckScreenRecording(int prompt) {
    @autoreleasepool {
        if (@available(macOS 10.15, *)) {
            if (prompt) {
                return CGRequestScreenCaptureAccess() ? 1 : 0;
            }
            return CGPreflightScreenCaptureAccess() ? 1 : 0;
        }
        return 1;
    }
}

void xzMainScreenSize(int *width, int *height) {
    CGDirectDisplayID mainDisplay = CGMainDisplayID();
    *width = (int)CGDisplayPixelsWide(mainDisplay);
    *height = (int)CGDisplayPixelsHigh(mainDisplay);
}

char *xzListWindowsJSON(void) {
    @autoreleasepool {
        NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
        pid_t frontPID = front ? front.processIdentifier : -1;

        NSMutableDictionary<NSNumber *, NSRunningApplication *> *appsByPID = [NSMutableDictionary dictionary];
        for (NSRunningApplication *app in [[NSWorkspace sharedWorkspace] runningApplications]) {
            appsByPID[@(app.processIdentifier)] = app;
        }

        CFArrayRef rawList = CGWindowListCopyWindowInfo(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
            kCGNullWindowID
        );
        NSMutableArray *result = [NSMutableArray array];
        if (rawList) {
            NSArray *windows = (__bridge NSArray *)rawList;
            for (NSDictionary *win in windows) {
                int layer = [win[(__bridge NSString *)kCGWindowLayer] intValue];
                if (layer != 0) continue; // 仅保留常规应用窗口，过滤菜单栏/灵动岛等系统浮层

                NSDictionary *boundsDict = win[(__bridge NSString *)kCGWindowBounds];
                CGRect rect = CGRectZero;
                if (!boundsDict || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &rect)) {
                    continue;
                }
                if (rect.size.width < 40 || rect.size.height < 30) continue;

                int pid = [win[(__bridge NSString *)kCGWindowOwnerPID] intValue];
                int wid = [win[(__bridge NSString *)kCGWindowNumber] intValue];
                NSString *owner = win[(__bridge NSString *)kCGWindowOwnerName] ?: @"";
                NSString *title = win[(__bridge NSString *)kCGWindowName] ?: @"";
                NSRunningApplication *app = appsByPID[@(pid)];
                NSString *bundleID = app.bundleIdentifier ?: @"";

                [result addObject:@{
                    @"windowId": @(wid),
                    @"pid": @(pid),
                    @"appName": owner,
                    @"bundleId": bundleID,
                    @"title": title,
                    // 必须显式使用 @YES/@NO：直接 @(pid == frontPID) 会按 int 装箱，JSON 输出 1/0 导致 Go 端解析 bool 失败。
                    @"frontmost": (pid == frontPID) ? @YES : @NO,
                    @"bounds": @{
                        @"x": @((int)llround(rect.origin.x)),
                        @"y": @((int)llround(rect.origin.y)),
                        @"w": @((int)llround(rect.size.width)),
                        @"h": @((int)llround(rect.size.height)),
                    }
                }];
            }
            CFRelease(rawList);
        }
        return xzToCStringJSON(result);
    }
}

int xzFocusApp(const char *appNameOrBundle, int launchIfNeeded) {
    @autoreleasepool {
        if (!appNameOrBundle || !*appNameOrBundle) return -1;
        NSString *query = [NSString stringWithUTF8String:appNameOrBundle];
        NSString *lower = [[query stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] lowercaseString];

        NSRunningApplication *matched = nil;
        for (NSRunningApplication *app in [[NSWorkspace sharedWorkspace] runningApplications]) {
            if (app.activationPolicy == NSApplicationActivationPolicyProhibited) continue;
            NSString *name = [app.localizedName lowercaseString] ?: @"";
            NSString *bundle = [app.bundleIdentifier lowercaseString] ?: @"";
            if ([name isEqualToString:lower] || [bundle isEqualToString:lower]) {
                matched = app;
                break;
            }
        }
        if (!matched) {
            for (NSRunningApplication *app in [[NSWorkspace sharedWorkspace] runningApplications]) {
                if (app.activationPolicy == NSApplicationActivationPolicyProhibited) continue;
                NSString *name = [app.localizedName lowercaseString] ?: @"";
                NSString *bundle = [app.bundleIdentifier lowercaseString] ?: @"";
                if ([name containsString:lower] || [bundle containsString:lower]) {
                    matched = app;
                    break;
                }
            }
        }
        if (matched) {
            [matched unhide];
            [matched activateWithOptions:NSApplicationActivateAllWindows];
            usleep(120000);
            return (int)matched.processIdentifier;
        }
        if (!launchIfNeeded) return -1;

        // 使用现代 macOS 13+ NSWorkspace API 按 Bundle ID 或常见应用目录查找并启动。
        NSWorkspace *ws = [NSWorkspace sharedWorkspace];
        NSURL *appURL = [ws URLForApplicationWithBundleIdentifier:query];
        if (!appURL) {
            NSString *bundleName = [query hasSuffix:@".app"] ? query : [query stringByAppendingString:@".app"];
            NSArray<NSString *> *searchDirs = @[
                @"/Applications",
                @"/System/Applications",
                @"/System/Applications/Utilities",
                [NSHomeDirectory() stringByAppendingPathComponent:@"Applications"]
            ];
            NSFileManager *fm = [NSFileManager defaultManager];
            for (NSString *dir in searchDirs) {
                NSString *candidate = [dir stringByAppendingPathComponent:bundleName];
                if ([fm fileExistsAtPath:candidate]) {
                    appURL = [NSURL fileURLWithPath:candidate];
                    break;
                }
            }
        }
        if (appURL) {
            NSWorkspaceOpenConfiguration *cfg = [NSWorkspaceOpenConfiguration configuration];
            cfg.activates = YES;
            __block pid_t launchedPID = -1;
            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            [ws openApplicationAtURL:appURL configuration:cfg completionHandler:^(NSRunningApplication *app, NSError *err) {
                if (app && !err) {
                    launchedPID = app.processIdentifier;
                }
                dispatch_semaphore_signal(sem);
            }];
            dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC)));
            if (launchedPID > 0) {
                usleep(300000);
                return (int)launchedPID;
            }
        }
        return -1;
    }
}

// 读取 AXUIElement 的字符串属性（nil 时返回空串）。
static NSString *xzAXString(AXUIElementRef el, CFStringRef attr) {
    CFTypeRef val = NULL;
    if (AXUIElementCopyAttributeValue(el, attr, &val) != kAXErrorSuccess || !val) {
        return @"";
    }
    NSString *out = @"";
    if (CFGetTypeID(val) == CFStringGetTypeID()) {
        out = [NSString stringWithString:(__bridge NSString *)val];
    } else if (CFGetTypeID(val) == CFNumberGetTypeID()) {
        out = [(__bridge NSNumber *)val stringValue];
    }
    CFRelease(val);
    return out ?: @"";
}

// 读取 AXUIElement 的屏幕逻辑边界框。
static BOOL xzAXFrame(AXUIElementRef el, CGRect *outRect) {
    CFTypeRef posVal = NULL;
    CFTypeRef sizeVal = NULL;
    if (AXUIElementCopyAttributeValue(el, kAXPositionAttribute, &posVal) != kAXErrorSuccess || !posVal) {
        return NO;
    }
    if (AXUIElementCopyAttributeValue(el, kAXSizeAttribute, &sizeVal) != kAXErrorSuccess || !sizeVal) {
        CFRelease(posVal);
        return NO;
    }
    CGPoint pt = CGPointZero;
    CGSize sz = CGSizeZero;
    BOOL okPos = AXValueGetValue((AXValueRef)posVal, kAXValueCGPointType, &pt);
    BOOL okSz = AXValueGetValue((AXValueRef)sizeVal, kAXValueCGSizeType, &sz);
    CFRelease(posVal);
    CFRelease(sizeVal);
    if (!okPos || !okSz) return NO;
    *outRect = CGRectMake(pt.x, pt.y, sz.width, sz.height);
    return YES;
}

// 判断 AX 角色是否属于值得暴露给模型的可交互控件。
static BOOL xzIsInteractiveRole(NSString *role, NSString *title, NSString *desc) {
    static NSSet *interactiveRoles = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        interactiveRoles = [[NSSet alloc] initWithArray:@[
            @"AXButton", @"AXTextField", @"AXTextArea", @"AXSearchField",
            @"AXComboBox", @"AXCheckBox", @"AXRadioButton", @"AXPopUpButton",
            @"AXMenuButton", @"AXMenuItem", @"AXLink", @"AXTab", @"AXTabButton",
            @"AXSlider", @"AXIncrementor", @"AXDisclosureTriangle", @"AXCell",
            @"AXRow", @"AXImage", @"AXToolbarButton"
        ]];
    });
    if ([interactiveRoles containsObject:role]) return YES;
    if (([role isEqualToString:@"AXStaticText"] || [role isEqualToString:@"AXGroup"]) &&
        (title.length > 0 || desc.length > 0)) {
        return YES;
    }
    return NO;
}

// 递归遍历无障碍控件树，提取位于窗口内、尺寸合理且可点击/可输入的控件。
static void xzWalkAX(AXUIElementRef el, int depth, int maxDepth, int maxElements,
                     CGRect clipRect, NSMutableArray *outList, NSMutableSet *seenKeys) {
    if (!el || depth > maxDepth || (int)outList.count >= maxElements) return;

    NSString *role = xzAXString(el, kAXRoleAttribute);
    NSString *title = xzAXString(el, kAXTitleAttribute);
    NSString *desc = xzAXString(el, kAXDescriptionAttribute);
    NSString *value = @"";
    if ([role isEqualToString:@"AXTextField"] || [role isEqualToString:@"AXTextArea"] ||
        [role isEqualToString:@"AXSearchField"] || [role isEqualToString:@"AXComboBox"] ||
        [role isEqualToString:@"AXCheckBox"] || [role isEqualToString:@"AXStaticText"]) {
        value = xzAXString(el, kAXValueAttribute);
        if (value.length > 80) value = [[value substringToIndex:80] stringByAppendingString:@"…"];
    }

    CGRect frame = CGRectZero;
    BOOL hasFrame = xzAXFrame(el, &frame);
    BOOL enabled = YES;
    CFTypeRef enVal = NULL;
    if (AXUIElementCopyAttributeValue(el, kAXEnabledAttribute, &enVal) == kAXErrorSuccess && enVal) {
        if (CFGetTypeID(enVal) == CFBooleanGetTypeID()) {
            enabled = CFBooleanGetValue((CFBooleanRef)enVal);
        }
        CFRelease(enVal);
    }

    BOOL hasActions = NO;
    CFArrayRef actions = NULL;
    if (AXUIElementCopyActionNames(el, &actions) == kAXErrorSuccess && actions) {
        for (NSString *act in (__bridge NSArray *)actions) {
            if ([act isEqualToString:@"AXPress"] || [act isEqualToString:@"AXConfirm"] || [act isEqualToString:@"AXPick"]) {
                hasActions = YES;
                break;
            }
        }
        CFRelease(actions);
    }

    if (hasFrame && frame.size.width >= 6 && frame.size.height >= 6 &&
        frame.size.width <= 3200 && frame.size.height <= 2200) {
        BOOL inClip = CGRectIsEmpty(clipRect) || CGRectIntersectsRect(clipRect, frame);
        BOOL want = inClip && (hasActions || xzIsInteractiveRole(role, title, desc));
        // 跳过既无文案也无动作的纯装饰容器/静态文本，降低上下文噪声
        if (want && ([role isEqualToString:@"AXGroup"] || [role isEqualToString:@"AXStaticText"] || [role isEqualToString:@"AXImage"])) {
            if (!hasActions && title.length == 0 && desc.length == 0 && value.length == 0) {
                want = NO;
            }
        }
        if (want) {
            NSString *dedup = [NSString stringWithFormat:@"%@|%d|%d|%d|%d|%@",
                               role, (int)llround(frame.origin.x), (int)llround(frame.origin.y),
                               (int)llround(frame.size.width), (int)llround(frame.size.height),
                               title.length > 0 ? title : desc];
            if (![seenKeys containsObject:dedup]) {
                [seenKeys addObject:dedup];
                [outList addObject:@{
                    @"id": @(outList.count + 1),
                    @"role": role ?: @"",
                    @"title": title ?: @"",
                    @"description": desc ?: @"",
                    @"value": value ?: @"",
                    @"enabled": enabled ? @YES : @NO,
                    @"bounds": @{
                        @"x": @((int)llround(frame.origin.x)),
                        @"y": @((int)llround(frame.origin.y)),
                        @"w": @((int)llround(frame.size.width)),
                        @"h": @((int)llround(frame.size.height)),
                    }
                }];
            }
        }
    }

    if ((int)outList.count >= maxElements) return;

    // 优先遍历 AXVisibleChildren（长列表只看可见项，避免扫描上千个不可见行）。
    CFTypeRef childrenVal = NULL;
    if (AXUIElementCopyAttributeValue(el, kAXVisibleChildrenAttribute, &childrenVal) != kAXErrorSuccess || !childrenVal) {
        AXUIElementCopyAttributeValue(el, kAXChildrenAttribute, &childrenVal);
    }
    if (childrenVal && CFGetTypeID(childrenVal) == CFArrayGetTypeID()) {
        CFArrayRef children = (CFArrayRef)childrenVal;
        CFIndex count = CFArrayGetCount(children);
        CFIndex limit = count > 120 ? 120 : count;
        for (CFIndex i = 0; i < limit && (int)outList.count < maxElements; i++) {
            AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex(children, i);
            xzWalkAX(child, depth + 1, maxDepth, maxElements, clipRect, outList, seenKeys);
        }
    }
    if (childrenVal) CFRelease(childrenVal);
}

char *xzInspectAppUIJSON(int pid, int maxElements) {
    @autoreleasepool {
        if (pid <= 0) return strdup("[]");
        if (maxElements <= 0) maxElements = 80;
        if (maxElements > 200) maxElements = 200;

        AXUIElementRef appEl = AXUIElementCreateApplication((pid_t)pid);
        if (!appEl) return strdup("[]");

        // 设置单次 AX IPC 超时为 1.2 秒，防止卡死目标进程拖住扫描。
        AXUIElementSetMessagingTimeout(appEl, 1.2f);

        NSMutableArray *outList = [NSMutableArray array];
        NSMutableSet *seenKeys = [NSMutableSet set];

        // 优先扫描焦点窗口（AXFocusedWindow），再退回主窗口或窗口列表首项。
        AXUIElementRef targetWin = NULL;
        CFTypeRef val = NULL;
        if (AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute, &val) == kAXErrorSuccess && val) {
            targetWin = (AXUIElementRef)val;
        } else if (AXUIElementCopyAttributeValue(appEl, kAXMainWindowAttribute, &val) == kAXErrorSuccess && val) {
            targetWin = (AXUIElementRef)val;
        } else if (AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute, &val) == kAXErrorSuccess && val) {
            if (CFGetTypeID(val) == CFArrayGetTypeID() && CFArrayGetCount((CFArrayRef)val) > 0) {
                targetWin = (AXUIElementRef)CFRetain(CFArrayGetValueAtIndex((CFArrayRef)val, 0));
            }
            CFRelease(val);
        }

        if (targetWin) {
            CGRect clipRect = CGRectZero;
            xzAXFrame(targetWin, &clipRect);
            xzWalkAX(targetWin, 0, 14, maxElements, clipRect, outList, seenKeys);
            CFRelease(targetWin);
        } else {
            xzWalkAX(appEl, 0, 10, maxElements, CGRectZero, outList, seenKeys);
        }

        CFRelease(appEl);
        return xzToCStringJSON(outList);
    }
}

int xzMouseMove(double x, double y) {
    CGPoint pt = CGPointMake(x, y);
    CGEventRef move = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
    if (!move) return -1;
    CGEventPost(kCGHIDEventTap, move);
    CFRelease(move);
    return 0;
}

int xzMouseClick(double x, double y, int button, int clickCount) {
    if (clickCount < 1) clickCount = 1;
    CGPoint pt = CGPointMake(x, y);
    CGMouseButton btn = kCGMouseButtonLeft;
    CGEventType downType = kCGEventLeftMouseDown;
    CGEventType upType = kCGEventLeftMouseUp;
    if (button == 1) {
        btn = kCGMouseButtonRight;
        downType = kCGEventRightMouseDown;
        upType = kCGEventRightMouseUp;
    } else if (button == 2) {
        btn = kCGMouseButtonCenter;
        downType = kCGEventOtherMouseDown;
        upType = kCGEventOtherMouseUp;
    }

    xzMouseMove(x, y);
    usleep(20000);

    for (int i = 1; i <= clickCount; i++) {
        CGEventRef down = CGEventCreateMouseEvent(NULL, downType, pt, btn);
        CGEventRef up = CGEventCreateMouseEvent(NULL, upType, pt, btn);
        if (!down || !up) {
            if (down) CFRelease(down);
            if (up) CFRelease(up);
            return -1;
        }
        CGEventSetIntegerValueField(down, kCGMouseEventClickState, i);
        CGEventSetIntegerValueField(up, kCGMouseEventClickState, i);
        CGEventPost(kCGHIDEventTap, down);
        usleep(25000);
        CGEventPost(kCGHIDEventTap, up);
        CFRelease(down);
        CFRelease(up);
        if (i < clickCount) usleep(40000);
    }
    return 0;
}

int xzMouseDrag(double x1, double y1, double x2, double y2) {
    CGPoint start = CGPointMake(x1, y1);
    CGPoint end = CGPointMake(x2, y2);
    xzMouseMove(x1, y1);
    usleep(25000);

    CGEventRef down = CGEventCreateMouseEvent(NULL, kCGEventLeftMouseDown, start, kCGMouseButtonLeft);
    if (!down) return -1;
    CGEventPost(kCGHIDEventTap, down);
    CFRelease(down);
    usleep(35000);

    const int steps = 12;
    for (int i = 1; i <= steps; i++) {
        double t = (double)i / (double)steps;
        CGPoint cur = CGPointMake(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t);
        CGEventRef drag = CGEventCreateMouseEvent(NULL, kCGEventLeftMouseDragged, cur, kCGMouseButtonLeft);
        if (drag) {
            CGEventPost(kCGHIDEventTap, drag);
            CFRelease(drag);
        }
        usleep(12000);
    }

    CGEventRef up = CGEventCreateMouseEvent(NULL, kCGEventLeftMouseUp, end, kCGMouseButtonLeft);
    if (!up) return -1;
    CGEventPost(kCGHIDEventTap, up);
    CFRelease(up);
    return 0;
}

int xzMouseScroll(double x, double y, int dx, int dy) {
    if (x >= 0 && y >= 0) {
        xzMouseMove(x, y);
        usleep(15000);
    }
    CGEventRef ev = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitPixel, 2, dy, dx);
    if (!ev) return -1;
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
    return 0;
}

int xzKeyCombo(uint16_t keyCode, uint64_t flags) {
    CGEventRef down = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)keyCode, true);
    CGEventRef up = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)keyCode, false);
    if (!down || !up) {
        if (down) CFRelease(down);
        if (up) CFRelease(up);
        return -1;
    }
    if (flags != 0) {
        CGEventSetFlags(down, (CGEventFlags)flags);
        CGEventSetFlags(up, (CGEventFlags)flags);
    }
    CGEventPost(kCGHIDEventTap, down);
    usleep(25000);
    CGEventPost(kCGHIDEventTap, up);
    CFRelease(down);
    CFRelease(up);
    return 0;
}

// 完整保存剪贴板所有条目的全部数据类型（纯文本/富文本/图片/文件等），用于粘贴后原样还原。
static NSArray *xzCapturePasteboardItems(NSPasteboard *pb) {
    NSMutableArray *saved = [NSMutableArray array];
    for (NSPasteboardItem *item in [pb pasteboardItems]) {
        NSMutableDictionary *byType = [NSMutableDictionary dictionary];
        for (NSString *type in [item types]) {
            NSData *data = [item dataForType:type];
            if (data) byType[type] = data;
        }
        if (byType.count > 0) [saved addObject:byType];
    }
    if (saved.count == 0) {
        // 兼容仅提供字符串的旧式剪贴板写入方。
        NSString *str = [pb stringForType:NSPasteboardTypeString];
        if (str) {
            NSData *data = [str dataUsingEncoding:NSUTF8StringEncoding];
            if (data) [saved addObject:@{ NSPasteboardTypeString: data }];
        }
    }
    return saved;
}

// 还原此前保存的剪贴板条目；无法还原的类型直接丢弃，不再留下模型输入文本。
static void xzRestorePasteboardItems(NSPasteboard *pb, NSArray *saved) {
    [pb clearContents];
    if (saved.count == 0) return;
    NSMutableArray *objects = [NSMutableArray array];
    for (NSDictionary *byType in saved) {
        NSPasteboardItem *item = [[NSPasteboardItem alloc] init];
        for (NSString *type in byType) {
            [item setData:byType[type] forType:type];
        }
        [objects addObject:item];
        [item release];
    }
    [pb writeObjects:objects];
}

int xzPasteText(const char *utf8Text) {
    @autoreleasepool {
        if (!utf8Text) return -1;
        NSString *text = [NSString stringWithUTF8String:utf8Text];
        if (!text) return -1;

        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        NSArray *saved = xzCapturePasteboardItems(pb);

        [pb clearContents];
        [pb setString:text forType:NSPasteboardTypeString];
        usleep(25000);

        // 发送 ⌘V（macOS 虚拟键码 0x09 = 'v'，kCGEventFlagMaskCommand）。
        int rc = xzKeyCombo(0x09, kCGEventFlagMaskCommand);
        usleep(140000);

        xzRestorePasteboardItems(pb, saved);
        return rc;
    }
}
