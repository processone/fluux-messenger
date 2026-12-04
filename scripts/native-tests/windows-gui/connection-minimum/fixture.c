#define _POSIX_C_SOURCE 200809L
#include <openssl/ssl.h>
#include <openssl/err.h>
#include <arpa/inet.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>

static unsigned int current_connection = 0;

static void output(SSL *ssl, const char *text) {
  size_t left = strlen(text);
  while (left) {
    int n = SSL_write(ssl, text, (int)left);
    if (n <= 0) return;
    text += n; left -= n;
  }
}
static void pre_tls_input(const char *text, const char *phase, const char *tag) {
  const char *start = text;
  if (!strncmp(start,"<?xml",5)) { const char *end=strstr(start,"?>"); if(end)start=end+2; }
  while (*start==' ' || *start=='\n' || *start=='\r' || *start=='\t')start++;
  const char *end=strchr(start,'>');
  int control_only = !strncmp(start,tag,strlen(tag)) && end;
  if (end) for(const char *tail=end+1;*tail;tail++) if(*tail!=' '&&*tail!='\n'&&*tail!='\r'&&*tail!='\t')control_only=0;
  printf("{\"event\":\"pre-tls-input\",\"connection\":%u,\"phase\":\"%s\",\"controlOnly\":%s,\"bytes\":%zu}\n",current_connection,phase,control_only?"true":"false",strlen(text)); fflush(stdout);
}
static void attribute(const char *text, const char *key, char *out, size_t size) {
  out[0] = 0;
  char pattern[64]; snprintf(pattern, sizeof(pattern), "%s=", key);
  const char *value = strstr(text, pattern);
  if (!value) return;
  value += strlen(pattern);
  char quote = *value++;
  if (quote != '\'' && quote != '"') return;
  const char *end = strchr(value, quote);
  if (!end || (size_t)(end-value) >= size) return;
  memcpy(out, value, end-value); out[end-value] = 0;
}
static unsigned int sm_handled = 0;
static int sm_issued = 0;
static char held_message[128] = "";
static char retained_user[16] = "alex";
static int message_replayed = 0;

static int hello(SSL *ssl, int *alert, void *arg) {
  (void)alert; (void)arg;
  const unsigned char *data = NULL; size_t length = 0;
  printf("{\"event\":\"client-hello\",\"connection\":%u,\"ciphers\":[",current_connection);
  length = SSL_client_hello_get0_ciphers(ssl,&data);
  for (size_t i=0;i+1<length;i+=2) printf("%s%u",i ? "," : "",((unsigned int)data[i]<<8)|data[i+1]);
  printf("],\"groups\":[");
  if (SSL_client_hello_get0_ext(ssl,10,&data,&length))
    for (size_t i=2;i+1<length;i+=2) printf("%s%u",i>2 ? "," : "",((unsigned int)data[i]<<8)|data[i+1]);
  printf("],\"versions\":[");
  if (SSL_client_hello_get0_ext(ssl,43,&data,&length))
    for (size_t i=1;i+1<length;i+=2) printf("%s%u",i>1 ? "," : "",((unsigned int)data[i]<<8)|data[i+1]);
  printf("],\"earlyData\":%s,",SSL_client_hello_get0_ext(ssl,42,&data,&length) ? "true":"false");
  printf("\"preSharedKey\":%s}\n",SSL_client_hello_get0_ext(ssl,41,&data,&length) ? "true":"false"); fflush(stdout);
  return SSL_CLIENT_HELLO_SUCCESS;
}
static volatile sig_atomic_t downgrade = 0;
static volatile sig_atomic_t active_fd = -1;
static volatile sig_atomic_t hold_handshake = 0;
static void toggle_handshake(int signal_number) {
  (void)signal_number;
  hold_handshake = !hold_handshake;
  const char *event = hold_handshake ? "{\"event\":\"hold-on\"}\n" : "{\"event\":\"hold-off\"}\n";
  if (write(STDOUT_FILENO,event,strlen(event)) < 0) _exit(3);
}
static void drop_connection(int signal_number) {
  (void)signal_number;
  downgrade = 1;
  if (active_fd >= 0) shutdown(active_fd, SHUT_RDWR);
}
static void restore_hybrid(int signal_number) {
  (void)signal_number; downgrade = 0;
  const char *event = "{\"event\":\"hybrid-restored\"}\n";
  if (write(STDOUT_FILENO,event,strlen(event)) < 0) _exit(3);
}
static void session(SSL *ssl, const char *domain) {
  char buffer[65536]; size_t used = 0; int authenticated = 0;
  char user[16] = "alex"; int sm_enabled = 0;
  for (;;) {
    int got = SSL_read(ssl, buffer+used, sizeof(buffer)-used-1);
    if (got <= 0) return;
    used += got; buffer[used] = 0;
    for (;;) {
      char *start = strchr(buffer, '<');
      if (!start) { used=0; break; }
      if (start != buffer) { used -= start-buffer; memmove(buffer,start,used+1); }
      char *end = NULL;
      if (!strncmp(buffer,"<stream:stream",14)) end = strchr(buffer,'>');
      else if (!strncmp(buffer,"<?xml",5)) end = strstr(buffer,"?>") ? strstr(buffer,"?>")+1 : NULL;
      else if (!strncmp(buffer,"</stream:stream",15)) return;
      else {
        char *tagend = strchr(buffer,'>');
        if (!tagend) break;
        if (tagend > buffer && tagend[-1]=='/') end=tagend;
        else {
          char tag[32]; size_t len=0;
          while (buffer[1+len] && buffer[1+len]!=' ' && buffer[1+len]!='>' && len<sizeof(tag)-1) { tag[len]=buffer[1+len]; len++; }
          tag[len]=0;
          char closing[40]; snprintf(closing,sizeof(closing),"</%s>",tag);
          char *close=strstr(tagend+1,closing);
          if (close) end=close+strlen(closing)-1;
        }
      }
      if (!end) break;
      size_t size=end-buffer+1; char saved=buffer[size]; buffer[size]=0;
      printf("{\"event\":\"received-frame\",\"kind\":\"%s\",\"connection\":%u}\n", !strncmp(buffer,"<auth ",6) ? "auth" : !strncmp(buffer,"<resume",7) ? "resume" : strstr(buffer,"urn:xmpp:sm:") ? "stream-management" : !strncmp(buffer,"<message",8) ? "message" : "other", current_connection); fflush(stdout);
      if (!strncmp(buffer,"<stream:stream",14)) {
        char header[1024];
        snprintf(header,sizeof(header),"<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='%s' id='fixture-stream' version='1.0'>",domain);
        output(ssl,header);
        output(ssl, authenticated ? "<stream:features><bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'/><sm xmlns='urn:xmpp:sm:3'/></stream:features>" : "<stream:features><mechanisms xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><mechanism>PLAIN</mechanism></mechanisms><sm xmlns='urn:xmpp:sm:3'/></stream:features>");
      } else if (!strncmp(buffer,"<enable",7)) {
        sm_issued = 1; sm_enabled = 1; sm_handled = 0; strcpy(retained_user,user);
        output(ssl,"<enabled xmlns='urn:xmpp:sm:3' id='fixture-resumable-session' resume='true' max='3600'/>");
        puts("{\"event\":\"sm-enabled\",\"resume\":true}"); fflush(stdout);
      } else if (!strncmp(buffer,"<resume",7)) {
        char previd[128]; attribute(buffer,"previd",previd,sizeof(previd));
        if (sm_issued && !strcmp(previd,"fixture-resumable-session")) {
          char reply[256]; snprintf(reply,sizeof(reply),"<resumed xmlns='urn:xmpp:sm:3' previd='fixture-resumable-session' h='%u'/>",sm_handled);
          authenticated=1; sm_enabled=1; strcpy(user,retained_user); output(ssl,reply);
          printf("{\"event\":\"sm-resumed\",\"handled\":%u}\n",sm_handled); fflush(stdout);
        } else output(ssl,"<failed xmlns='urn:xmpp:sm:3'><item-not-found xmlns='urn:ietf:params:xml:ns:xmpp-stanzas'/></failed>");
      } else if (!strncmp(buffer,"<r ",3)) {
        char reply[128]; snprintf(reply,sizeof(reply),"<a xmlns='urn:xmpp:sm:3' h='%u'/>",sm_handled); output(ssl,reply);
      } else if (!strncmp(buffer,"<auth ",6)) {
        unsigned char decoded[1024]={0};
        const char *body=strchr(buffer,'>')+1; const char *tail=strstr(body,"</auth>");
        int length = tail ? EVP_DecodeBlock(decoded,(const unsigned char *)body,(int)(tail-body)) : -1;
        const unsigned char *name = decoded;
        if (length>0 && decoded[0]==0) name=decoded+1;
        if (length>0 && (!strcmp((const char *)name,"alex") || !strcmp((const char *)name,"second")) && !strcmp((const char *)name+strlen((const char *)name)+1,"fixture-password")) {
          strcpy(user,!strcmp((const char *)name,"alex") ? "alex" : "second"); authenticated=1;
          output(ssl,"<success xmlns='urn:ietf:params:xml:ns:xmpp-sasl'/>");
          printf("{\"event\":\"authenticated\",\"fixtureUser\":\"%s\"}\n",user); fflush(stdout);
        } else { output(ssl,"<failure xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><not-authorized/></failure>"); }
      } else if (!strncmp(buffer,"<iq ",4)) {
        if (sm_enabled) sm_handled++;
        char id[128],type[16],reply[4096]; attribute(buffer,"id",id,sizeof(id)); attribute(buffer,"type",type,sizeof(type));
        if (!strcmp(type,"get") || !strcmp(type,"set")) {
          if (strstr(buffer,"urn:ietf:params:xml:ns:xmpp-bind")) snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' id='%s' type='result'><bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'><jid>%s@%s/native-check</jid></bind></iq>",id,user,domain);
          else if (strstr(buffer,"http://jabber.org/protocol/disco#info")) snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' from='%s' id='%s' type='result'><query xmlns='http://jabber.org/protocol/disco#info'><identity category='server' type='im' name='TLS reporting fixture'/><feature var='jabber:iq:roster'/></query></iq>",domain,id);
          else if (strstr(buffer,"jabber:iq:roster")) {
            if (getenv("FIXTURE_PEER")) snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' id='%s' type='result'><query xmlns='jabber:iq:roster'><item jid='peer@%s' name='Fixture peer' subscription='both'/></query></iq>",id,domain);
            else snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' id='%s' type='result'><query xmlns='jabber:iq:roster'/></iq>",id);
          }
          else snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' id='%s' type='result'/>",id);
          output(ssl,reply);
          if (getenv("FIXTURE_PEER") && strstr(buffer,"jabber:iq:roster")) {
            snprintf(reply,sizeof(reply),"<presence xmlns='jabber:client' from='peer@%s/fixture' to='%s@%s/native-check'><show>chat</show></presence>",domain,user,domain); output(ssl,reply);
          }
        }
      } else if (!strncmp(buffer,"<message",8)) {
        char id[128]; attribute(buffer,"id",id,sizeof(id));
        if (strstr(buffer,"<body") && !held_message[0]) { strcpy(held_message,id); printf("{\"event\":\"pending-message\",\"id\":\"%s\",\"handled\":%u}\n",id,sm_handled); }
        else if (strstr(buffer,"<body") && !strcmp(held_message,id)) { message_replayed=1; if (sm_enabled) sm_handled++; printf("{\"event\":\"message-replayed\",\"id\":\"%s\",\"handled\":%u}\n",id,sm_handled); }
        else if (sm_enabled && !held_message[0]) sm_handled++;
        if (message_replayed) { char ack[128]; snprintf(ack,sizeof(ack),"<a xmlns='urn:xmpp:sm:3' h='%u'/>",sm_handled); output(ssl,ack); }
        fflush(stdout);
      } else if (!strncmp(buffer,"<presence",9)) { if (sm_enabled) sm_handled++; puts("{\"event\":\"presence\"}"); fflush(stdout); }
      buffer[size]=saved; used-=size; memmove(buffer,buffer+size,used+1);
    }
    if (used==sizeof(buffer)-1) return;
  }
}
int main(int argc,char **argv) {
  if (argc!=8) { fprintf(stderr,"certificate key version group mode port domain\n"); return 2; }
  int version;
  if (!strcmp(argv[3],"1.2")) version=TLS1_2_VERSION;
  else if (!strcmp(argv[3],"1.3")) version=TLS1_3_VERSION;
  else { fprintf(stderr,"version must be 1.2 or 1.3\n"); return 2; }
  signal(SIGPIPE,SIG_IGN);
  /* Strict C17 can give signal() resetting, non-restarting semantics; controls must survive repeated use and blocked accept(). */
  struct sigaction controls={.sa_flags=SA_RESTART};
  if (sigemptyset(&controls.sa_mask)!=0) return 2;
  controls.sa_handler=drop_connection;
  if (sigaction(SIGUSR1,&controls,NULL)!=0) return 2;
  controls.sa_handler=restore_hybrid;
  if (sigaction(SIGUSR2,&controls,NULL)!=0) return 2;
  controls.sa_handler=toggle_handshake;
  if (sigaction(SIGURG,&controls,NULL)!=0) return 2;
  SSL_CTX *ctx=SSL_CTX_new(TLS_server_method());
  if (!ctx || SSL_CTX_set_min_proto_version(ctx,version)!=1 || SSL_CTX_set_max_proto_version(ctx,version)!=1 || SSL_CTX_set1_groups_list(ctx,argv[4])!=1 || SSL_CTX_use_certificate_file(ctx,argv[1],SSL_FILETYPE_PEM)!=1 || SSL_CTX_use_PrivateKey_file(ctx,argv[2],SSL_FILETYPE_PEM)!=1) { ERR_print_errors_fp(stderr); return 2; }
  SSL_CTX_set_client_hello_cb(ctx,hello,NULL);
  int listener=socket(AF_INET,SOCK_STREAM,0); int yes=1; setsockopt(listener,SOL_SOCKET,SO_REUSEADDR,&yes,sizeof(yes));
  struct sockaddr_in addr={.sin_family=AF_INET,.sin_addr.s_addr=htonl(INADDR_LOOPBACK),.sin_port=htons(atoi(argv[6]))};
  if (bind(listener,(struct sockaddr *)&addr,sizeof(addr)) || listen(listener,8)) { perror("listen"); return 2; }
  socklen_t len=sizeof(addr); getsockname(listener,(struct sockaddr *)&addr,&len);
  printf("{\"event\":\"listening\",\"port\":%d}\n",ntohs(addr.sin_port)); fflush(stdout);
  unsigned int accepted_count=0;
  for (;;) {
    int fd=accept(listener,NULL,NULL); if (fd<0) return 2;
    active_fd=fd;
    unsigned int connection=++accepted_count; current_connection=connection;
    printf("{\"event\":\"accepted\",\"connection\":%u}\n",connection);
    if (hold_handshake) printf("{\"event\":\"handshake-held\",\"connection\":%u}\n",connection);
    fflush(stdout);
    while (hold_handshake) pause();
    struct timeval timeout={.tv_sec=15}; setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout));
    if (!strcmp(argv[5],"starttls")) {
      char prelude[16384]={0}; size_t used=0;
      while (!strstr(prelude,">")) { int n=recv(fd,prelude+used,sizeof(prelude)-used-1,0); if (n<=0) break; used+=n; }
      pre_tls_input(prelude,"stream","<stream:stream");
      char features[1024];
      snprintf(features,sizeof(features),"<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='%s' id='starttls-fixture' version='1.0'><stream:features><starttls xmlns='urn:ietf:params:xml:ns:xmpp-tls'><required/></starttls></stream:features>",argv[7]);
      send(fd,features,strlen(features),0);
      memset(prelude,0,sizeof(prelude)); used=0;
      while (!strstr(prelude,"/>")) { int n=recv(fd,prelude+used,sizeof(prelude)-used-1,0); if (n<=0) break; used+=n; }
      pre_tls_input(prelude,"starttls","<starttls");
      const char *proceed="<proceed xmlns='urn:ietf:params:xml:ns:xmpp-tls'/>"; send(fd,proceed,strlen(proceed),0);
    }
    if (SSL_CTX_set1_groups_list(ctx,downgrade ? "X25519" : argv[4]) != 1) return 3;
    if (downgrade) {
      puts("{\"event\":\"classical-only\"}"); fflush(stdout);
    }
    SSL *ssl=SSL_new(ctx); SSL_set_fd(ssl,fd);
    if (SSL_accept(ssl)==1) {
      printf("{\"event\":\"negotiated\",\"version\":\"%s\",\"versionId\":%d,\"group\":\"%s\",\"suite\":\"%s\",\"suiteId\":%u}\n",SSL_get_version(ssl),SSL_version(ssl),SSL_get0_group_name(ssl),SSL_get_cipher_name(ssl),SSL_CIPHER_get_protocol_id(SSL_get_current_cipher(ssl))); fflush(stdout);
      timeout.tv_sec=0; setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout));
      session(ssl,argv[7]);
    } else { printf("{\"event\":\"handshake-refused\",\"connection\":%u}\n",connection); fflush(stdout); ERR_print_errors_fp(stderr); }
    SSL_free(ssl); active_fd=-1; close(fd);
    printf("{\"event\":\"connection-ended\",\"connection\":%u}\n",connection); puts("{\"event\":\"closed\"}"); fflush(stdout);
  }
}
