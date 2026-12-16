//go:build darwin && cgo

package keychain

/*
#cgo LDFLAGS: -framework CoreFoundation -framework Security
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <stdlib.h>

static CFMutableDictionaryRef item(const char *name) {
	CFMutableDictionaryRef query = CFDictionaryCreateMutable(NULL, 0,
		&kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	CFStringRef account = CFStringCreateWithCString(NULL, name, kCFStringEncodingUTF8);
	CFDictionarySetValue(query, kSecClass, kSecClassGenericPassword);
	CFDictionarySetValue(query, kSecAttrService, CFSTR("com.xingzhou.agent.native"));
	CFDictionarySetValue(query, kSecAttrAccount, account);
	CFRelease(account);
	return query;
}

static OSStatus save_key(const char *name, const char *bytes, CFIndex length) {
	CFMutableDictionaryRef query = item(name);
	CFDataRef secret = CFDataCreate(NULL, (const UInt8 *)bytes, length);
	CFDictionarySetValue(query, kSecValueData, secret);
	OSStatus status = SecItemAdd(query, NULL);
	CFRelease(secret);
	CFRelease(query);
	return status;
}

static OSStatus load_key(const char *name, CFDataRef *result) {
	CFMutableDictionaryRef query = item(name);
	CFDictionarySetValue(query, kSecReturnData, kCFBooleanTrue);
	CFDictionarySetValue(query, kSecMatchLimit, kSecMatchLimitOne);
	OSStatus status = SecItemCopyMatching(query, (CFTypeRef *)result);
	CFRelease(query);
	return status;
}

static OSStatus delete_key(const char *name) {
	CFMutableDictionaryRef query = item(name);
	OSStatus status = SecItemDelete(query);
	CFRelease(query);
	return status == errSecItemNotFound ? errSecSuccess : status;
}

static void release_data(CFDataRef data) { CFRelease(data); }
*/
import "C"

import (
	"fmt"
	"unsafe"
)

func (System) Available() bool { return true }

func (System) Put(ref, key string) error {
	name := C.CString(ref)
	defer C.free(unsafe.Pointer(name))
	data := C.CBytes([]byte(key))
	defer C.free(data)
	return check(C.save_key(name, (*C.char)(data), C.CFIndex(len(key))))
}

func (System) Get(ref string) (string, error) {
	name := C.CString(ref)
	defer C.free(unsafe.Pointer(name))
	var data C.CFDataRef
	if err := check(C.load_key(name, &data)); err != nil {
		return "", err
	}
	defer C.release_data(data)
	return string(C.GoBytes(unsafe.Pointer(C.CFDataGetBytePtr(data)), C.int(C.CFDataGetLength(data)))), nil
}

func (System) Delete(ref string) error {
	name := C.CString(ref)
	defer C.free(unsafe.Pointer(name))
	return check(C.delete_key(name))
}

func check(status C.OSStatus) error {
	if status != 0 {
		return fmt.Errorf("钥匙串状态 %d", status)
	}
	return nil
}
