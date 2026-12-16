// AppKit 打开/保存面板的原生实现。
// 关键点：NSOpenPanel/NSSavePanel 必须在主线程创建并弹出，否则 macOS 26 上
// 面板会出现但所有点击（包括取消/打开）都无响应。

#import <Cocoa/Cocoa.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#include <stdlib.h>
#include <string.h>
#include "_cgo_export.h"

static void XZActivateApp(void) {
    if (@available(macOS 14.0, *)) {
        [NSApp activate];
    } else {
        [NSApp activateIgnoringOtherApps:YES];
    }
}

static NSWindow *XZDialogHostWindow(void) {
    NSWindow *w = [NSApp mainWindow];
    if (w != nil && w.isVisible && !w.isSheet) {
        return w;
    }
    w = [NSApp keyWindow];
    if (w != nil && w.isVisible && !w.isSheet) {
        return w;
    }
    for (NSWindow *cand in [NSApp windows]) {
        if (cand.isVisible && !cand.isSheet && cand.level == NSNormalWindowLevel) {
            return cand;
        }
    }
    return nil;
}

static void XZDeliverResult(NSString *path) {
    const char *utf8 = path != nil ? [path UTF8String] : "";
    char *copy = strdup(utf8 != NULL ? utf8 : "");
    xingzhouNativeDialogResult(copy != NULL ? copy : "");
    free(copy);
}

void xingzhouPickDirectory(const char *title) {
    NSString *nsTitle = title != NULL ? [NSString stringWithUTF8String:title] : @"选择项目文件夹";
    dispatch_async(dispatch_get_main_queue(), ^{
        XZActivateApp();
        NSOpenPanel *panel = [NSOpenPanel openPanel];
        panel.message = nsTitle;
        panel.prompt = @"选择";
        panel.canChooseFiles = NO;
        panel.canChooseDirectories = YES;
        panel.canCreateDirectories = YES;
        panel.allowsMultipleSelection = NO;
        panel.resolvesAliases = YES;
        panel.treatsFilePackagesAsDirectories = NO;
        [panel retain];
        NSWindow *host = XZDialogHostWindow();
        if (host != nil) {
            [panel beginSheetModalForWindow:host completionHandler:^(NSModalResponse result) {
                NSString *path = (result == NSModalResponseOK && panel.URL != nil) ? [panel.URL path] : @"";
                XZDeliverResult(path);
                [panel release];
            }];
        } else {
            NSModalResponse result = [panel runModal];
            NSString *path = (result == NSModalResponseOK && panel.URL != nil) ? [panel.URL path] : @"";
            XZDeliverResult(path);
            [panel release];
        }
    });
}

void xingzhouSaveFile(const char *title, const char *defaultName) {
    NSString *nsTitle = title != NULL ? [NSString stringWithUTF8String:title] : @"保存文件";
    NSString *nsName = defaultName != NULL ? [NSString stringWithUTF8String:defaultName] : @"";
    dispatch_async(dispatch_get_main_queue(), ^{
        XZActivateApp();
        NSSavePanel *panel = [NSSavePanel savePanel];
        panel.message = nsTitle;
        panel.nameFieldStringValue = nsName;
        panel.canCreateDirectories = YES;
        if (@available(macOS 11.0, *)) {
            NSMutableArray<UTType *> *types = [NSMutableArray array];
            for (NSString *ext in @[@"md", @"txt"]) {
                UTType *type = [UTType typeWithFilenameExtension:ext];
                if (type != nil) {
                    [types addObject:type];
                }
            }
            if (types.count > 0) {
                panel.allowedContentTypes = types;
            }
        }
        [panel retain];
        NSWindow *host = XZDialogHostWindow();
        if (host != nil) {
            [panel beginSheetModalForWindow:host completionHandler:^(NSModalResponse result) {
                NSString *path = (result == NSModalResponseOK && panel.URL != nil) ? [panel.URL path] : @"";
                XZDeliverResult(path);
                [panel release];
            }];
        } else {
            NSModalResponse result = [panel runModal];
            NSString *path = (result == NSModalResponseOK && panel.URL != nil) ? [panel.URL path] : @"";
            XZDeliverResult(path);
            [panel release];
        }
    });
}
