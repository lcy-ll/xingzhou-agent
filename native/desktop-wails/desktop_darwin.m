#import <Cocoa/Cocoa.h>
#import <Carbon/Carbon.h>
#import <UserNotifications/UserNotifications.h>

extern void xzQuick(void);

void xzNotify(const char *text) {
    @autoreleasepool {
        NSString *body = [NSString stringWithUTF8String:text];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (NSApp.active || !NSBundle.mainBundle.bundleIdentifier) return;
            UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
            [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert completionHandler:^(BOOL allowed, NSError *error) {
                if (!allowed) return;
                UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
                content.title = @"行舟";
                content.body = body;
                UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString content:content trigger:nil];
                [center addNotificationRequest:request withCompletionHandler:nil];
                [content release];
            }];
        });
    }
}

// 只在快问期间浮动主窗口，退出恢复原有位置和最小尺寸。
static NSWindow *quickWindow;
static NSRect oldFrame;
static NSSize oldMin;
static NSInteger oldLevel;

static OSStatus showQuick(EventHandlerCallRef next, EventRef event, void *context) {
    EventHotKeyID key;
    if (GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, NULL, sizeof(key), NULL, &key) != noErr ||
        key.signature != 'XZHQ') return eventNotHandledErr;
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

void xzRegister(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        EventTypeSpec type = { kEventClassKeyboard, kEventHotKeyPressed };
        EventHotKeyID key = { 'XZHQ', 1 };
        EventHotKeyRef ref;
        InstallApplicationEventHandler(showQuick, 1, &type, NULL, NULL);
        RegisterEventHotKey(kVK_ANSI_K, cmdKey | optionKey, key, GetApplicationEventTarget(), 0, &ref);
    });
}

void xzRestore(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!quickWindow) return;
        quickWindow.minSize = oldMin;
        quickWindow.level = oldLevel;
        [quickWindow setFrame:oldFrame display:YES];
        quickWindow = nil;
    });
}
