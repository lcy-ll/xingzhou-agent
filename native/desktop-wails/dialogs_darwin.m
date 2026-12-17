// AppKit 打开/保存面板的原生实现。
// 关键点：NSOpenPanel/NSSavePanel 必须在主线程创建并弹出，否则 macOS 26 上
// 面板会出现但所有点击（包括取消/打开）都无响应。

#import <Cocoa/Cocoa.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#include <stdlib.h>
#include <string.h>
#include "_cgo_export.h"

// XZActivateApp 将当前桌面应用激活到前台，确保随后弹出的系统面板可获得焦点。
static void XZActivateApp(void) {
    if (@available(macOS 14.0, *)) {
        [NSApp activate];
    } else {
        [NSApp activateIgnoringOtherApps:YES];
    }
}

// XZDialogHostWindow 查找适合作为面板宿主的可见主窗口，用于以 Sheet 形式挂载。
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

// XZDeliverResult 将选定路径转为 UTF-8 字符串并回调回 Go 侧等待通道。
static void XZDeliverResult(NSString *path) {
    const char *utf8 = path != nil ? [path UTF8String] : "";
    char *copy = strdup(utf8 != NULL ? utf8 : "");
    xingzhouNativeDialogResult(copy != NULL ? copy : "");
    free(copy);
}

// xingzhouPickDirectory 在主线程弹出 NSOpenPanel 供用户选择项目文件夹。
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

// xingzhouSaveFile 在主线程弹出 NSSavePanel 供用户选择导出文件保存位置。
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
