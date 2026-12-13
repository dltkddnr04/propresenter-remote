package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

func TestStableBackendDoesNotInterruptActiveRequest(t *testing.T) {
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	old := http.HandlerFunc(func(w http.ResponseWriter,_ *http.Request){close(entered);<-release;fmt.Fprint(w,"old")})
	next := http.HandlerFunc(func(w http.ResponseWriter,_ *http.Request){fmt.Fprint(w,"new")})
	r := &stableBackend{handler:old}
	first:=httptest.NewRecorder()
	go func(){r.ServeHTTP(first,httptest.NewRequest("GET","/",nil));close(done)}()
	<-entered
	if r.trySwap(next){t.Error("swapped active generation")}
	close(release)
	<-done
	if first.Body.String()!="old"{t.Fatal(first.Body.String())}
	if !r.trySwap(next){t.Fatal("idle swap refused")}
	second:=httptest.NewRecorder()
	r.ServeHTTP(second,httptest.NewRequest("GET","/",nil))
	if second.Body.String()!="new"{t.Fatal(second.Body.String())}
}

func TestVerifiedUpdateRejectsTamperingAndDowngrade(t *testing.T){
	pub,priv,err:=ed25519.GenerateKey(rand.Reader);if err!=nil{t.Fatal(err)}
	archive:=[]byte("test archive")
	digest:=sha256.Sum256(archive)
	manifest:=[]byte(fmt.Sprintf("%x  %s\n",digest,releaseZip))
	p:=&updatePackage{Tag:"v0.3.1",Manifest:manifest,Archive:archive}
	p.Signature=[]byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv,append([]byte(p.Tag+"\n"),manifest...))))
	if err:=verifyPackage(p,pub,"0.3.0");err!=nil{t.Fatal(err)}
	if err:=verifyPackage(p,pub,"0.3.1");err==nil{t.Fatal("same version accepted")}
	if err:=verifyPackage(p,pub,"0.4.0");err==nil{t.Fatal("downgrade accepted")}
	p.Tag="v0.3.2"
	if err:=verifyPackage(p,pub,"0.3.0");err==nil{t.Fatal("unsigned version accepted")}
	p.Tag="v0.3.1";p.Archive=[]byte("tampered")
	if err:=verifyPackage(p,pub,"0.3.0");err==nil{t.Fatal("tampered archive accepted")}
}

func TestUpdateArchiveRejectsTraversalAndSymlink(t *testing.T){
	for _,entry:=range []struct{name string;mode os.FileMode}{
		{releaseBundle+"/../escape",0644},
		{"/tmp/escape",0644},
		{releaseBundle+"/Contents/link",os.ModeSymlink|0777},
	}{
		var b bytes.Buffer
		z:=zip.NewWriter(&b)
		h:=&zip.FileHeader{Name:entry.name};h.SetMode(entry.mode)
		w,err:=z.CreateHeader(h);if err!=nil{t.Fatal(err)}
		io.WriteString(w,"data");if err:=z.Close();err!=nil{t.Fatal(err)}
		if err:=extractPackage(b.Bytes(),t.TempDir());err==nil{t.Fatalf("unsafe entry accepted: %s",entry.name)}
	}
}

func TestPackagedBackendHandoff(t *testing.T){
	exe:=os.Getenv("PP_BACKEND_TEST_BINARY")
	if exe==""{t.Skip("packaged binary not available")}
	upstream:=httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){
		if r.URL.Path!="/v1/trigger/next"{t.Errorf("unexpected upstream path %s",r.URL.Path)}
		if r.Header.Get("X-ProPresenter-Token")!=""{t.Error("token leaked")}
		w.WriteHeader(204)
	}))
	defer upstream.Close()
	fallback:=http.HandlerFunc(func(w http.ResponseWriter,_ *http.Request){w.WriteHeader(503)})
	router:=&stableBackend{handler:fallback}
	supervisor:=&backendSupervisor{router:router,fallback:fallback,config:backendConfig{WorkerURL:upstream.URL,ProPresenterURL:upstream.URL,Token:"test-token"}}
	defer supervisor.close()
	ctx,cancel:=context.WithTimeout(context.Background(),15*time.Second);defer cancel()
	if err:=supervisor.replace(ctx,exe);err!=nil{t.Fatal(err)}
	first:=supervisor.current
	front:=httptest.NewServer(router);defer front.Close()
	call:=func() {
		req,err:=http.NewRequestWithContext(ctx,"GET",front.URL+"/v1/trigger/next",nil);if err!=nil{t.Fatal(err)}
		req.Header.Set("X-ProPresenter-Token","test-token")
		req.Header.Set("Origin",front.URL)
		resp,err:=front.Client().Do(req);if err!=nil{t.Fatal(err)}
		defer resp.Body.Close()
		if resp.StatusCode!=204{t.Fatalf("command status %d",resp.StatusCode)}
	}
	call()
	if err:=supervisor.replace(ctx,exe);err!=nil{t.Fatal(err)}
	if first==supervisor.current || first.cmd.Process.Pid==supervisor.current.cmd.Process.Pid{t.Fatal("backend process did not change")}
	select{case <-first.done:default:t.Fatal("old backend not retired")}
	call()
}

func TestRetainedOfflineAssetsSurviveGenerationSwitch(t *testing.T) {
	old := http.HandlerFunc(func(w http.ResponseWriter,_ *http.Request){fmt.Fprint(w,"old asset")})
	next := http.HandlerFunc(func(w http.ResponseWriter,_ *http.Request){fmt.Fprint(w,"new backend")})
	r := &stableBackend{handler:old,assets:map[string]http.Handler{"/__pp_offline/assets/old.js":old}}
	if !r.trySwap(next){t.Fatal("idle swap refused")}
	w:=httptest.NewRecorder()
	r.ServeHTTP(w,httptest.NewRequest("GET","/__pp_offline/assets/old.js",nil))
	if w.Body.String()!="old asset"{t.Fatal(w.Body.String())}
}

func TestPackagedArchiveStaging(t *testing.T) {
	filename:=os.Getenv("PP_BACKEND_TEST_ARCHIVE")
	version:=os.Getenv("PP_BACKEND_TEST_VERSION")
	if filename==""||version==""{t.Skip("packaged archive not available")}
	data,err:=os.ReadFile(filename);if err!=nil{t.Fatal(err)}
	ctx,cancel:=context.WithTimeout(context.Background(),30*time.Second);defer cancel()
	exe,dir,err:=stagePackage(ctx,&updatePackage{Tag:"v"+version,Archive:data})
	if err!=nil{t.Fatal(err)}
	defer os.RemoveAll(dir)
	p,err:=startBackend(ctx,exe,backendConfig{WorkerURL:"http://127.0.0.1:1",ProPresenterURL:"http://127.0.0.1:1",Token:"test-token"})
	if err!=nil{t.Fatal(err)}
	p.close()
}
