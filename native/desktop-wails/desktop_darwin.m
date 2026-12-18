// macOS 原生桌面扩展：基于 Cocoa/Carbon/UserNotifications 实现后台系统通知与全局快问浮窗（⌘⌥K）。
#import <Cocoa/Cocoa.h>
#import <Carbon/Carbon.h>
#import <UserNotifications/UserNotifications.h>

extern void xzQuick(void);
extern void xzEmergencyStop(void);

// xzNotifyWithTitle 在应用非活跃且具备合法 Bundle ID 时请求通知权限并投递带标题的系统提醒。
void xzNotifyWithTitle(const char *title, const char *text) {
    @autoreleasepool {
        NSString *heading = title != NULL ? [NSString stringWithUTF8String:title] : @"行舟";
        NSString *body = text != NULL ? [NSString stringWithUTF8String:text] : @"";
        dispatch_async(dispatch_get_main_queue(), ^{
            if (NSApp.active || !NSBundle.mainBundle.bundleIdentifier) return;
            UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
            [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound) completionHandler:^(BOOL allowed, NSError *error) {
                if (!allowed) return;
                UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
                content.title = heading;
                content.body = body;
                content.sound = [UNNotificationSound defaultSound];
                UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString content:content trigger:nil];
                [center addNotificationRequest:request withCompletionHandler:nil];
                [content release];
            }];
        });
    }
}

// xzNotify 兼容原先仅传正文的调用，默认标题为「行舟」。
void xzNotify(const char *text) {
    xzNotifyWithTitle("行舟", text);
}

// xzSetDockBadge 设置 Dock 图标角标数字；count<=0 时清除角标。
void xzSetDockBadge(int count) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (count > 0) {
            NSApp.dockTile.badgeLabel = [NSString stringWithFormat:@"%d", count];
        } else {
            NSApp.dockTile.badgeLabel = nil;
        }
        [NSApp.dockTile display];
    });
}

// 只在快问期间浮动主窗口，退出恢复原有位置和最小尺寸。
static NSWindow *quickWindow;
static NSRect oldFrame;
static NSSize oldMin;
static NSInteger oldLevel;

// showQuick 响应全局热键事件：⌘⌥K 唤起快问浮窗，⌘⇧Esc 触发全局紧急刹车。
static OSStatus showQuick(EventHandlerCallRef next, EventRef event, void *context) {
    EventHotKeyID key;
    if (GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, NULL, sizeof(key), NULL, &key) != noErr) {
        return eventNotHandledErr;
    }
    if (key.signature == 'XZES') {
        xzEmergencyStop();
        return noErr;
    }
    if (key.signature != 'XZHQ') return eventNotHandledErr;
    NSWindow *window = NSApp.mainWindow;
    if (!window) {
        for (NSWindow *candidate in NSApp.windows) {
            if (candidate.canBecomeMainWindow && ![candidate isKindOfClass:NSPanel.class]) {
                window = candidate;
                break;
            }
        }
    }
    if (!window || NSApp.modalWindow) return noErr;
    [NSApp activateIgnoringOtherApps:YES];
    [window makeKeyAndOrderFront:nil];
    if (!(window.styleMask & NSWindowStyleMaskFullScreen) && !quickWindow) {
        quickWindow = window;
        oldFrame = window.frame;
        oldMin = window.minSize;
        oldLevel = window.level;
        window.minSize = NSMakeSize(460, 240);
        window.level = NSFloatingWindowLevel;
        [window setContentSize:NSMakeSize(620, 250)];
        [window center];
    }
    xzQuick();
    return noErr;
}

// xzRegister 在主线程安装事件处理器并注册全局热键（⌘⌥K 快问、⌘⇧Esc 电脑操控急停）。
void xzRegister(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        EventTypeSpec type = { kEventClassKeyboard, kEventHotKeyPressed };
        EventHotKeyID quickKey = { 'XZHQ', 1 };
        EventHotKeyID stopKey = { 'XZES', 2 };
        EventHotKeyRef ref1, ref2;
        InstallApplicationEventHandler(showQuick, 1, &type, NULL, NULL);
        RegisterEventHotKey(kVK_ANSI_K, cmdKey | optionKey, quickKey, GetApplicationEventTarget(), 0, &ref1);
        RegisterEventHotKey(kVK_Escape, cmdKey | shiftKey, stopKey, GetApplicationEventTarget(), 0, &ref2);
    });
}

// xzRestore 退出快问模式，将主窗口恢复至浮动前的尺寸、位置与窗口层级。
void xzRestore(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!quickWindow) return;
        quickWindow.minSize = oldMin;
        quickWindow.level = oldLevel;
        [quickWindow setFrame:oldFrame display:YES];
        quickWindow = nil;
    });
}
