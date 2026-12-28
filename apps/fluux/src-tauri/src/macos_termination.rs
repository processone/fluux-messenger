use std::{
    mem,
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc, OnceLock,
    },
    time::{Duration, Instant},
};

use block2::RcBlock;
use core_foundation::runloop::{CFRunLoopGetMain, CFRunLoopWakeUp};
use objc2::{
    ffi,
    runtime::{AnyObject, Imp, Sel},
    sel, MainThreadMarker,
};
use objc2_app_kit::{NSApplication, NSApplicationTerminateReply, NSModalPanelRunLoopMode};
use objc2_foundation::{NSArray, NSRunLoop, NSRunLoopCommonModes, NSTimer};

use super::GRACEFUL_SHUTDOWN_TIMEOUT;

const IDLE: u8 = 0;
const WAITING: u8 = 1;
const REPLIED: u8 = 2;

#[derive(Default)]
struct DeferredQuit(AtomicU8);

impl DeferredQuit {
    const fn new() -> Self {
        Self(AtomicU8::new(IDLE))
    }

    fn request(&self, begin: impl FnOnce()) -> NSApplicationTerminateReply {
        match self
            .0
            .compare_exchange(IDLE, WAITING, Ordering::Relaxed, Ordering::Relaxed)
        {
            Ok(_) => begin(),
            Err(REPLIED) => return NSApplicationTerminateReply::TerminateNow,
            Err(_) => {}
        }
        NSApplicationTerminateReply::TerminateLater
    }

    fn reply(&self, accept: impl FnOnce()) {
        if self
            .0
            .compare_exchange(WAITING, REPLIED, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            accept();
        }
    }

    fn owns_exit(&self) -> bool {
        self.0.load(Ordering::Relaxed) != IDLE
    }
}

struct Shutdown {
    deadline: Arc<OnceLock<Instant>>,
    begin: Box<dyn Fn() + Send + Sync>,
}

static SHUTDOWN: OnceLock<Shutdown> = OnceLock::new();
static DEFERRED: DeferredQuit = DeferredQuit::new();

pub(super) fn install(
    deadline: Arc<OnceLock<Instant>>,
    begin: impl Fn() + Send + Sync + 'static,
) -> bool {
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    let app = NSApplication::sharedApplication(mtm);
    let Some(delegate) = app.delegate() else {
        return false;
    };
    let selector = sel!(applicationShouldTerminate:);
    // Extend Tao's existing delegate, leaving its termination notification and
    // all other methods in place. Never replace a method supplied by Tao.
    let added = unsafe {
        let class = ffi::object_getClass(std::ptr::from_ref(&*delegate).cast());
        if !ffi::class_getInstanceMethod(class, selector).is_null() {
            return false;
        }
        type ShouldTerminate = unsafe extern "C-unwind" fn(
            &AnyObject,
            Sel,
            &NSApplication,
        ) -> NSApplicationTerminateReply;
        // NSApplicationTerminateReply is NSUInteger on the supported 64-bit targets.
        ffi::class_addMethod(
            class.cast_mut(),
            selector,
            mem::transmute::<ShouldTerminate, Imp>(should_terminate),
            c"Q@:@".as_ptr(),
        )
        .as_bool()
    };
    if !added
        || SHUTDOWN
            .set(Shutdown {
                deadline,
                begin: Box::new(begin),
            })
            .is_err()
    {
        return false;
    }
    // Refresh AppKit's delegate capabilities without losing the Tao delegate.
    app.setDelegate(None);
    app.setDelegate(Some(&delegate));
    true
}

unsafe extern "C-unwind" fn should_terminate(
    _: &AnyObject,
    _: Sel,
    _: &NSApplication,
) -> NSApplicationTerminateReply {
    let Some(shutdown) = SHUTDOWN.get() else {
        return NSApplicationTerminateReply::TerminateNow;
    };
    DEFERRED.request(|| {
        let deadline = Instant::now() + GRACEFUL_SHUTDOWN_TIMEOUT;
        let first = shutdown.deadline.set(deadline).is_ok();
        let deadline = shutdown.deadline.get().copied().unwrap_or(deadline);
        arm_fallback(
            &NSRunLoop::currentRunLoop(),
            deadline.saturating_duration_since(Instant::now()),
            || {
                reply_to_appkit("fallback");
            },
        );
        tracing::debug!("AppKit termination deferred for graceful shutdown");
        if first {
            (shutdown.begin)();
        }
    })
}

fn arm_fallback(
    run_loop: &NSRunLoop,
    remaining: Duration,
    expire: impl Fn() + Send + Sync + 'static,
) {
    let block = RcBlock::new(move |_| expire());
    // AppKit runs a modal loop after NSTerminateLater. Tao's ordinary event
    // queue must not be required for the watchdog or the affirmative reply.
    unsafe {
        let timer =
            NSTimer::timerWithTimeInterval_repeats_block(remaining.as_secs_f64(), false, &block);
        run_loop.addTimer_forMode(&timer, NSRunLoopCommonModes);
        run_loop.addTimer_forMode(&timer, NSModalPanelRunLoopMode);
    }
}

pub(super) fn owns_exit() -> bool {
    DEFERRED.owns_exit()
}

pub(super) fn complete_pending() -> bool {
    if !owns_exit() {
        return false;
    }
    // Queue the reply on AppKit's thread, after any in-flight delegate or IPC
    // callback returns. It must also be serviced in the modal termination mode.
    let block = RcBlock::new(|| reply_to_appkit("frontend acknowledgement"));
    unsafe {
        let modes = NSArray::from_slice(&[NSRunLoopCommonModes, NSModalPanelRunLoopMode]);
        NSRunLoop::mainRunLoop().performInModes_block(&modes, &block);
        CFRunLoopWakeUp(CFRunLoopGetMain());
    }
    true
}

fn reply_to_appkit(reason: &str) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    DEFERRED.reply(|| {
        tracing::debug!(%reason, "AppKit termination accepted");
        NSApplication::sharedApplication(mtm).replyToApplicationShouldTerminate(true);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::rc::autoreleasepool;
    use objc2_foundation::NSDate;
    use std::{cell::Cell, sync::atomic::AtomicBool};

    #[test]
    fn system_quit_starts_once_and_only_replies_after_cleanup_or_fallback() {
        let quit = DeferredQuit::default();
        let cleanups = Cell::new(0);
        let replies = Cell::new(0);
        let clean_up = || cleanups.set(cleanups.get() + 1);
        let accept = || replies.set(replies.get() + 1);

        // The Dock and system must keep waiting on the same cleanup after a repeated request.
        quit.reply(accept);
        assert_eq!(replies.get(), 0);
        assert_eq!(
            quit.request(clean_up),
            NSApplicationTerminateReply::TerminateLater
        );
        assert_eq!(
            quit.request(clean_up),
            NSApplicationTerminateReply::TerminateLater
        );
        assert_eq!(cleanups.get(), 1);
        assert_eq!(replies.get(), 0);
        quit.reply(accept);
        quit.reply(accept);
        assert_eq!(replies.get(), 1);
        assert_eq!(
            quit.request(clean_up),
            NSApplicationTerminateReply::TerminateNow
        );
        assert_eq!(cleanups.get(), 1);
    }

    #[test]
    fn native_quit_fallback_fires_in_appkits_termination_mode() {
        autoreleasepool(|_| {
            let run_loop = NSRunLoop::currentRunLoop();
            let expired = Arc::new(AtomicBool::new(false));
            let fired = expired.clone();
            arm_fallback(&run_loop, Duration::ZERO, move || {
                fired.store(true, Ordering::Relaxed)
            });
            let limit = NSDate::dateWithTimeIntervalSinceNow(1.0);
            while !expired.load(Ordering::Relaxed)
                && run_loop.runMode_beforeDate(unsafe { NSModalPanelRunLoopMode }, &limit)
                && limit.timeIntervalSinceNow() > 0.0
            {}
            assert!(expired.load(Ordering::Relaxed));
        });
    }
}
