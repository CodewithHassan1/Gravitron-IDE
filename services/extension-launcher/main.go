//go:build windows

package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

var (
	modUserenv  = syscall.NewLazyDLL("userenv.dll")
	modKernel32 = syscall.NewLazyDLL("kernel32.dll")
	modAdvapi32 = syscall.NewLazyDLL("advapi32.dll")

	procCreateAppContainerProfile                = modUserenv.NewProc("CreateAppContainerProfile")
	procDeriveAppContainerSidFromAppContainerName = modUserenv.NewProc("DeriveAppContainerSidFromAppContainerName")
	procDeleteAppContainerProfile                = modUserenv.NewProc("DeleteAppContainerProfile")

	procInitializeProcThreadAttributeList = modKernel32.NewProc("InitializeProcThreadAttributeList")
	procUpdateProcThreadAttribute         = modKernel32.NewProc("UpdateProcThreadAttribute")
	procDeleteProcThreadAttributeList     = modKernel32.NewProc("DeleteProcThreadAttributeList")
	procCreateProcessW                    = modKernel32.NewProc("CreateProcessW")
	procCreateJobObjectW                  = modKernel32.NewProc("CreateJobObjectW")
	procSetInformationJobObject           = modKernel32.NewProc("SetInformationJobObject")
	procAssignProcessToJobObject          = modKernel32.NewProc("AssignProcessToJobObject")
	procTerminateJobObject                = modKernel32.NewProc("TerminateJobObject")
	procResumeThread                      = modKernel32.NewProc("ResumeThread")
	procLocalFree                         = modKernel32.NewProc("LocalFree")

	procFreeSid               = modAdvapi32.NewProc("FreeSid")
	procGetNamedSecurityInfoW = modAdvapi32.NewProc("GetNamedSecurityInfoW")
	procSetNamedSecurityInfoW = modAdvapi32.NewProc("SetNamedSecurityInfoW")
	procSetEntriesInAclW      = modAdvapi32.NewProc("SetEntriesInAclW")
)

const (
	PROC_THREAD_ATTRIBUTE_HANDLE_LIST           = 0x00020002
	PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009
	EXTENDED_STARTUPINFO_PRESENT                = 0x00080000
	CREATE_SUSPENDED                            = 0x00000004
	CREATE_UNICODE_ENVIRONMENT                  = 0x00000400
	CREATE_NO_WINDOW                            = 0x08000000
	STARTF_USESTDHANDLES                        = 0x00000100

	JobObjectExtendedLimitInformation = 9
	JobObjectCpuRateControlInformation = 15
	JOB_OBJECT_LIMIT_ACTIVE_PROCESS    = 0x00000008
	JOB_OBJECT_LIMIT_PROCESS_MEMORY    = 0x00000100
	JOB_OBJECT_LIMIT_JOB_MEMORY        = 0x00000200
	JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
	JOB_OBJECT_CPU_RATE_CONTROL_ENABLE = 0x1
	JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP = 0x4

	SE_FILE_OBJECT            = 1
	DACL_SECURITY_INFORMATION = 0x00000004
	GRANT_ACCESS              = 1
	REVOKE_ACCESS             = 4
	TRUSTEE_IS_SID            = 0
	TRUSTEE_IS_UNKNOWN        = 0
	NO_MULTIPLE_TRUSTEE       = 0
	CONTAINER_INHERIT_ACE     = 0x2
	OBJECT_INHERIT_ACE        = 0x1
	FILE_GENERIC_READ         = 0x00120089
	FILE_GENERIC_EXECUTE      = 0x001200A0
	ERROR_ALREADY_EXISTS_HR   = 0x800700B7
)

type SECURITY_CAPABILITIES struct {
	AppContainerSid uintptr
	Capabilities    uintptr
	CapabilityCount uint32
	Reserved        uint32
}

type STARTUPINFOEXW struct {
	StartupInfo   syscall.StartupInfo
	AttributeList uintptr
}

type JOBOBJECT_BASIC_LIMIT_INFORMATION struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type IO_COUNTERS struct {
	ReadOperationCount  uint64
	WriteOperationCount uint64
	OtherOperationCount uint64
	ReadTransferCount   uint64
	WriteTransferCount  uint64
	OtherTransferCount  uint64
}

type JOBOBJECT_EXTENDED_LIMIT_INFORMATION struct {
	BasicLimitInformation JOBOBJECT_BASIC_LIMIT_INFORMATION
	IoInfo                IO_COUNTERS
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

type JOBOBJECT_CPU_RATE_CONTROL_INFORMATION struct {
	ControlFlags uint32
	CpuRate      uint32
}

type TRUSTEE_W struct {
	MultipleTrustee          uintptr
	MultipleTrusteeOperation uint32
	TrusteeForm              uint32
	TrusteeType              uint32
	PtstrName                uintptr
}

type EXPLICIT_ACCESS_W struct {
	AccessPermissions uint32
	AccessMode        uint32
	Inheritance       uint32
	Trustee           TRUSTEE_W
}

func utf16Ptr(s string) (*uint16, error) {
	return syscall.UTF16PtrFromString(s)
}

func createOrDeriveAppContainer(profileName string) (uintptr, error) {
	namePtr, err := utf16Ptr(profileName)
	if err != nil {
		return 0, err
	}
	dispPtr, _ := utf16Ptr("Gravitron Isolated Extension")
	descPtr, _ := utf16Ptr("Gravitron IDE OS-enforced AppContainer extension sandbox")

	var sid uintptr
	hr, _, _ := procCreateAppContainerProfile.Call(
		uintptr(unsafe.Pointer(namePtr)),
		uintptr(unsafe.Pointer(dispPtr)),
		uintptr(unsafe.Pointer(descPtr)),
		0,
		0,
		uintptr(unsafe.Pointer(&sid)),
	)
	if hr == 0 && sid != 0 {
		return sid, nil
	}
	if uint32(hr) == ERROR_ALREADY_EXISTS_HR {
		hr2, _, _ := procDeriveAppContainerSidFromAppContainerName.Call(
			uintptr(unsafe.Pointer(namePtr)),
			uintptr(unsafe.Pointer(&sid)),
		)
		if hr2 == 0 && sid != 0 {
			return sid, nil
		}
		return 0, fmt.Errorf("DeriveAppContainerSidFromAppContainerName failed: 0x%x", uint32(hr2))
	}
	return 0, fmt.Errorf("CreateAppContainerProfile failed: 0x%x", uint32(hr))
}

func deleteAppContainer(profileName string) {
	namePtr, err := utf16Ptr(profileName)
	if err != nil {
		return
	}
	_, _, _ = procDeleteAppContainerProfile.Call(uintptr(unsafe.Pointer(namePtr)))
}

func modifyPathAcl(targetPath string, sid uintptr, mode uint32, perms uint32, inherit uint32) error {
	pathPtr, err := utf16Ptr(targetPath)
	if err != nil {
		return err
	}
	var oldDacl uintptr
	var sd uintptr
	ret, _, _ := procGetNamedSecurityInfoW.Call(
		uintptr(unsafe.Pointer(pathPtr)),
		SE_FILE_OBJECT,
		DACL_SECURITY_INFORMATION,
		0,
		0,
		uintptr(unsafe.Pointer(&oldDacl)),
		0,
		uintptr(unsafe.Pointer(&sd)),
	)
	if ret != 0 {
		return fmt.Errorf("GetNamedSecurityInfoW(%s) failed: %d", targetPath, ret)
	}
	if sd != 0 {
		defer procLocalFree.Call(sd)
	}

	ea := EXPLICIT_ACCESS_W{
		AccessPermissions: perms,
		AccessMode:        mode,
		Inheritance:       inherit,
		Trustee: TRUSTEE_W{
			MultipleTrustee:          0,
			MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
			TrusteeForm:              TRUSTEE_IS_SID,
			TrusteeType:              TRUSTEE_IS_UNKNOWN,
			PtstrName:                sid,
		},
	}

	var newDacl uintptr
	ret2, _, _ := procSetEntriesInAclW.Call(
		1,
		uintptr(unsafe.Pointer(&ea)),
		oldDacl,
		uintptr(unsafe.Pointer(&newDacl)),
	)
	if ret2 != 0 {
		return fmt.Errorf("SetEntriesInAclW(%s) failed: %d", targetPath, ret2)
	}
	if newDacl != 0 {
		defer procLocalFree.Call(newDacl)
	}

	ret3, _, _ := procSetNamedSecurityInfoW.Call(
		uintptr(unsafe.Pointer(pathPtr)),
		SE_FILE_OBJECT,
		DACL_SECURITY_INFORMATION,
		0,
		0,
		newDacl,
		0,
	)
	if ret3 != 0 {
		return fmt.Errorf("SetNamedSecurityInfoW(%s) failed: %d", targetPath, ret3)
	}
	return nil
}

func quoteArg(arg string) string {
	if arg == "" {
		return `""`
	}
	if !strings.ContainsAny(arg, " \t\"") {
		return arg
	}
	escaped := strings.ReplaceAll(arg, `"`, `\"`)
	return `"` + escaped + `"`
}

func runProbe() int {
	probeName := fmt.Sprintf("Gravitron.Probe.%d", os.Getpid())
	sid, err := createOrDeriveAppContainer(probeName)
	if err != nil {
		out, _ := json.Marshal(map[string]any{
			"ok":      false,
			"backend": "windows_appcontainer",
			"reason":  err.Error(),
		})
		fmt.Println(string(out))
		return 1
	}
	procFreeSid.Call(sid)
	deleteAppContainer(probeName)
	out, _ := json.Marshal(map[string]any{
		"ok":      true,
		"backend": "windows_appcontainer",
	})
	fmt.Println(string(out))
	return 0
}

func main() {
	os.Exit(run())
}

func run() int {
	probe := flag.Bool("probe", false, "Probe Windows AppContainer availability and exit")
	profile := flag.String("profile", "", "AppContainer profile name")
	runtimePath := flag.String("runtime", "", "Path to Node or Electron runtime binary")
	bootstrapPath := flag.String("bootstrap", "", "Path to bootstrap JS file")
	extDir := flag.String("ext-dir", "", "Canonical extension directory (read-only)")
	wsDir := flag.String("ws-dir", "", "Optional canonical workspace directory (read-only)")
	extID := flag.String("ext-id", "", "Extension identifier")
	apiVersion := flag.String("api-version", "1.0", "Extension API version")
	mainRel := flag.String("main-rel", "index.js", "Relative main script path")
	permissions := flag.String("permissions", "", "Comma-separated extension permissions")
	networkMode := flag.String("network-mode", "none", "none or egress_proxy_approved")
	memoryMB := flag.Uint("memory-mb", 256, "Job Object per-process memory cap in MB")
	maxPids := flag.Uint("max-pids", 32, "Job Object active process limit")
	flag.Parse()

	if *probe {
		return runProbe()
	}

	if *profile == "" || *runtimePath == "" || *bootstrapPath == "" || *extDir == "" {
		fmt.Fprintln(os.Stderr, "gravitron-ext-sandbox: --profile, --runtime, --bootstrap, and --ext-dir are required")
		return 2
	}

	runtimeAbs, err := filepath.EvalSymlinks(*runtimePath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: invalid runtime path: %v\n", err)
		return 2
	}
	bootstrapAbs, err := filepath.EvalSymlinks(*bootstrapPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: invalid bootstrap path: %v\n", err)
		return 2
	}
	extAbs, err := filepath.EvalSymlinks(*extDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: invalid ext-dir: %v\n", err)
		return 2
	}
	var wsAbs string
	if *wsDir != "" {
		wsAbs, err = filepath.EvalSymlinks(*wsDir)
		if err != nil {
			fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: invalid ws-dir: %v\n", err)
			return 2
		}
	}

	sid, err := createOrDeriveAppContainer(*profile)
	if err != nil {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: AppContainer init failed: %v\n", err)
		return 3
	}
	defer func() {
		procFreeSid.Call(sid)
		deleteAppContainer(*profile)
	}()

	// Grant minimal read/execute ACLs and revoke all of them unconditionally on exit.
	var grantedPaths []string
	grantAndTrack := func(p string, perms uint32, inherit uint32) error {
		if err := modifyPathAcl(p, sid, GRANT_ACCESS, perms, inherit); err != nil {
			return err
		}
		grantedPaths = append(grantedPaths, p)
		return nil
	}
	defer func() {
		for i := len(grantedPaths) - 1; i >= 0; i-- {
			_ = modifyPathAcl(grantedPaths[i], sid, REVOKE_ACCESS, 0, 0)
		}
	}()

	runtimeDir := filepath.Dir(runtimeAbs)
	bootstrapDir := filepath.Dir(bootstrapAbs)
	_ = grantAndTrack(runtimeDir, FILE_GENERIC_READ|FILE_GENERIC_EXECUTE, CONTAINER_INHERIT_ACE|OBJECT_INHERIT_ACE)
	if err := grantAndTrack(bootstrapDir, FILE_GENERIC_READ, CONTAINER_INHERIT_ACE|OBJECT_INHERIT_ACE); err != nil {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: ACL grant failed for bootstrap: %v\n", err)
		return 4
	}
	if err := grantAndTrack(extAbs, FILE_GENERIC_READ, CONTAINER_INHERIT_ACE|OBJECT_INHERIT_ACE); err != nil {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: ACL grant failed for extension dir: %v\n", err)
		return 4
	}
	if wsAbs != "" {
		if err := grantAndTrack(wsAbs, FILE_GENERIC_READ, CONTAINER_INHERIT_ACE|OBJECT_INHERIT_ACE); err != nil {
			fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: ACL grant failed for workspace dir: %v\n", err)
			return 4
		}
	}

	// Create Windows Job Object with process-tree kill, PID limit, and memory limit.
	jobHandle, _, jobErr := procCreateJobObjectW.Call(0, 0)
	if jobHandle == 0 {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: CreateJobObjectW failed: %v\n", jobErr)
		return 5
	}
	defer func() {
		_, _, _ = procTerminateJobObject.Call(jobHandle, 1)
		_ = syscall.CloseHandle(syscall.Handle(jobHandle))
	}()

	var limits JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags =
		JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
			JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
			JOB_OBJECT_LIMIT_PROCESS_MEMORY |
			JOB_OBJECT_LIMIT_JOB_MEMORY
	limits.BasicLimitInformation.ActiveProcessLimit = uint32(*maxPids)
	limits.ProcessMemoryLimit = uintptr(*memoryMB) * 1024 * 1024
	limits.JobMemoryLimit = uintptr(*memoryMB) * 2 * 1024 * 1024

	okSet, _, setErr := procSetInformationJobObject.Call(
		jobHandle,
		JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)),
		unsafe.Sizeof(limits),
	)
	if okSet == 0 {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: SetInformationJobObject failed: %v\n", setErr)
		return 5
	}

	// CPU rate control: hard cap at 25% of a CPU. Fail loudly if unavailable.
	cpuRate := JOBOBJECT_CPU_RATE_CONTROL_INFORMATION{
		ControlFlags: JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
		CpuRate:      2500, // 25.00% (units of 1/100th percent)
	}
	okCpu, _, cpuErr := procSetInformationJobObject.Call(
		jobHandle,
		JobObjectCpuRateControlInformation,
		uintptr(unsafe.Pointer(&cpuRate)),
		unsafe.Sizeof(cpuRate),
	)
	if okCpu == 0 {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: SetInformationJobObject(CpuRateControl) failed: %v\n", cpuErr)
		return 5
	}

	// Inherit ONLY stdin/stdout/stderr via PROC_THREAD_ATTRIBUTE_HANDLE_LIST.
	stdinH, _ := syscall.GetStdHandle(syscall.STD_INPUT_HANDLE)
	stdoutH, _ := syscall.GetStdHandle(syscall.STD_OUTPUT_HANDLE)
	stderrH, _ := syscall.GetStdHandle(syscall.STD_ERROR_HANDLE)
	_ = syscall.SetHandleInformation(stdinH, syscall.HANDLE_FLAG_INHERIT, syscall.HANDLE_FLAG_INHERIT)
	_ = syscall.SetHandleInformation(stdoutH, syscall.HANDLE_FLAG_INHERIT, syscall.HANDLE_FLAG_INHERIT)
	_ = syscall.SetHandleInformation(stderrH, syscall.HANDLE_FLAG_INHERIT, syscall.HANDLE_FLAG_INHERIT)

	var inheritHandles []syscall.Handle
	seenHandles := map[syscall.Handle]bool{}
	for _, h := range []syscall.Handle{stdinH, stdoutH, stderrH} {
		if h != 0 && h != syscall.InvalidHandle && !seenHandles[h] {
			seenHandles[h] = true
			inheritHandles = append(inheritHandles, h)
		}
	}

	attrCount := uint32(1)
	if len(inheritHandles) > 0 {
		attrCount = 2
	}

	// Prepare AppContainer PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES with ZERO capabilities (network=none).
	var attrSize uintptr
	_, _, _ = procInitializeProcThreadAttributeList.Call(0, uintptr(attrCount), 0, uintptr(unsafe.Pointer(&attrSize)))
	if attrSize == 0 {
		fmt.Fprintln(os.Stderr, "gravitron-ext-sandbox: InitializeProcThreadAttributeList size query failed")
		return 6
	}
	attrBuf := make([]byte, attrSize)
	attrPtr := uintptr(unsafe.Pointer(&attrBuf[0]))
	okInit, _, initErr := procInitializeProcThreadAttributeList.Call(attrPtr, uintptr(attrCount), 0, uintptr(unsafe.Pointer(&attrSize)))
	if okInit == 0 {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: InitializeProcThreadAttributeList failed: %v\n", initErr)
		return 6
	}
	defer procDeleteProcThreadAttributeList.Call(attrPtr)

	secCaps := SECURITY_CAPABILITIES{
		AppContainerSid: sid,
		Capabilities:    0,
		CapabilityCount: 0,
		Reserved:        0,
	}
	okUpd, _, updErr := procUpdateProcThreadAttribute.Call(
		attrPtr,
		0,
		PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
		uintptr(unsafe.Pointer(&secCaps)),
		unsafe.Sizeof(secCaps),
		0,
		0,
	)
	if okUpd == 0 {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: UpdateProcThreadAttribute(SecurityCapabilities) failed: %v\n", updErr)
		return 6
	}

	if len(inheritHandles) > 0 {
		okHL, _, hlErr := procUpdateProcThreadAttribute.Call(
			attrPtr,
			0,
			PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
			uintptr(unsafe.Pointer(&inheritHandles[0])),
			uintptr(len(inheritHandles))*unsafe.Sizeof(inheritHandles[0]),
			0,
			0,
		)
		if okHL == 0 {
			fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: UpdateProcThreadAttribute(HandleList) failed: %v\n", hlErr)
			return 6
		}
	}

	// Strip parent environment completely so zero host secrets leak into the AppContainer.
	sysRoot := os.Getenv("SystemRoot")
	if sysRoot == "" {
		sysRoot = `C:\Windows`
	}
	localAppData := os.Getenv("LOCALAPPDATA")
	hasWs := "0"
	if wsAbs != "" {
		hasWs = "1"
	}
	os.Clearenv()
	_ = os.Setenv("SystemRoot", sysRoot)
	if localAppData != "" {
		_ = os.Setenv("LOCALAPPDATA", localAppData)
	}
	_ = os.Setenv("ELECTRON_RUN_AS_NODE", "1")
	_ = os.Setenv("GRAVITRON_EXTENSION_ID", *extID)
	_ = os.Setenv("GRAVITRON_API_VERSION", *apiVersion)
	_ = os.Setenv("GRAVITRON_EXTENSION_MAIN", *mainRel)
	_ = os.Setenv("GRAVITRON_PERMISSIONS", *permissions)
	_ = os.Setenv("GRAVITRON_HAS_WORKSPACE", hasWs)
	_ = os.Setenv("GRAVITRON_NETWORK_MODE", *networkMode)
	_ = os.Setenv("GRAVITRON_EXT_ROOT", extAbs)
	_ = os.Setenv("GRAVITRON_BOOTSTRAP", bootstrapAbs)
	if wsAbs != "" {
		_ = os.Setenv("GRAVITRON_WS_ROOT", wsAbs)
	}

	var siEx STARTUPINFOEXW
	siEx.StartupInfo.Cb = uint32(unsafe.Sizeof(siEx))
	siEx.StartupInfo.Flags = STARTF_USESTDHANDLES
	siEx.StartupInfo.StdInput = stdinH
	siEx.StartupInfo.StdOutput = stdoutH
	siEx.StartupInfo.StdErr = stderrH
	siEx.AttributeList = attrPtr

	appNamePtr, err := utf16Ptr(runtimeAbs)
	if err != nil {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: app name error: %v\n", err)
		return 7
	}
	evalLoader := `const fs=require('fs');const vm=require('vm');const f=process.env.GRAVITRON_BOOTSTRAP;const code=fs.readFileSync(f,'utf8');vm.runInThisContext('(function(exports,require,module,__filename,__dirname){\n'+code+'\n})',{filename:f})(exports,require,module,f,require('path').dirname(f));`
	cmdLine := quoteArg(runtimeAbs) + " -e " + quoteArg(evalLoader)
	cmdLinePtr, err := utf16Ptr(cmdLine)
	if err != nil {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: command line error: %v\n", err)
		return 7
	}

	var pi syscall.ProcessInformation
	flags := uint32(CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW)
	okCreate, _, createErr := procCreateProcessW.Call(
		uintptr(unsafe.Pointer(appNamePtr)),
		uintptr(unsafe.Pointer(cmdLinePtr)),
		0,
		0,
		1,
		uintptr(flags),
		0,
		0,
		uintptr(unsafe.Pointer(&siEx)),
		uintptr(unsafe.Pointer(&pi)),
	)
	if okCreate == 0 {
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: CreateProcessW failed: %v\n", createErr)
		return 8
	}
	defer func() {
		_ = syscall.CloseHandle(pi.Thread)
		_ = syscall.CloseHandle(pi.Process)
	}()

	okAssign, _, assignErr := procAssignProcessToJobObject.Call(jobHandle, uintptr(pi.Process))
	if okAssign == 0 {
		_ = syscall.TerminateProcess(pi.Process, 1)
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: AssignProcessToJobObject failed: %v\n", assignErr)
		return 9
	}

	resCnt, _, resErr := procResumeThread.Call(uintptr(pi.Thread))
	if int32(resCnt) == -1 {
		_ = syscall.TerminateProcess(pi.Process, 1)
		fmt.Fprintf(os.Stderr, "gravitron-ext-sandbox: ResumeThread failed: %v\n", resErr)
		return 10
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sigCh
		_, _, _ = procTerminateJobObject.Call(jobHandle, 1)
	}()

	_, _ = syscall.WaitForSingleObject(pi.Process, syscall.INFINITE)
	var exitCode uint32
	_ = syscall.GetExitCodeProcess(pi.Process, &exitCode)
	return int(exitCode)
}
